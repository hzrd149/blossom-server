/**
 * BUD-02: PUT /upload — Upload a blob
 * BUD-06: HEAD /upload — Preflight check
 *
 * Upload pipeline (main thread responsibilities):
 *   1. BUD-11 auth check
 *   2. Content-Length required → 411 if absent
 *   3. Content-Length > maxSize → 413 (body never read)
 *   4. MIME type allowlist check → 415
 *   5. X-SHA-256 format + auth x-tag validation; banned pubkey / banned X-SHA-256 → 403
 *   6. Dedup admission: a stored row for X-SHA-256 must match Content-Length → 409 otherwise
 *      (body never read). Dedup bodies are hashed like any upload, so ownership of a
 *      stored blob is granted only on proof of possession.
 *   7. Pool worker available? → 503 if pool full (body never read)
 *   8. Generate tmpPath, dispatch stream to worker (zero-copy transfer), capped at the
 *      stored size for a dedup candidate or at maxSize otherwise, and cut with 408 when
 *      no data arrives for upload.bodyIdleTimeout
 *   9. Await { hash, size } from worker
 *  10. Verify computed hash === X-SHA-256 header (if provided) — worker also checks,
 *      but we re-verify here before committing. Banned hash → 403
 *  11. Under a per-hash lease, re-read the row. A stored blob's staged bytes are discarded
 *      and its descriptor returned with 200; otherwise commit the staged bytes
 *      (Deno.rename tmpPath → <storageDir>/<hash>.<ext>, atomic, main thread)
 *  12. db.insertBlob() — metadata write, main thread
 *  13. Return BlobDescriptor JSON (201 for a newly stored blob, 200 for a stored one)
 *
 * Worker responsibilities (upload-worker.ts):
 *   - Open tmpPath for writing
 *   - Accumulate chunks for SHA-256
 *   - Post { hash, size } or { error } back
 */

import { Hono } from "@hono/hono";
import { HTTPException } from "@hono/hono/http-exception";
import type { Client } from "@libsql/client";
import { ulid } from "@std/ulid";
import { type BlobRecord, getBlob, hasBlob, insertBlob, isOwner, touchBlob } from "../db/blobs.ts";
import { requireAuth, requireXTag } from "../middleware/auth.ts";
import type { BlossomVariables } from "../middleware/auth.ts";
import { debug } from "../middleware/debug.ts";
import { errorResponse } from "../middleware/errors.ts";
import type { IBlobStorage } from "../storage/interface.ts";
import { withBlobLock } from "../storage/blob-lock.ts";
import { getPool, WorkerJobError } from "../workers/pool.ts";
import type { Config } from "../config/schema.ts";
import type { ServerRuntime } from "../runtime.ts";
import { mimeToExt } from "../utils/mime.ts";
import { type Nip94Tag, nip94Tags, optionalNip94Tags } from "../utils/nip94.ts";
import { BODY_IDLE_TIMEOUT_ERROR, byteCapGuard, withBodyDeadline } from "../utils/streams.ts";
import { getBaseUrl, getBlobUrl } from "../utils/url.ts";
import { getFileRule } from "../prune/rules.ts";
import { extractDimensions } from "../optimize/dimensions.ts";
import { BLOB_BLOCKED_REASON, isAuthPubkeyBanned, rejectBannedPubkey, rejectBlockedBlob } from "./moderation-guard.ts";

/** BUD-02 Blob Descriptor */
interface BlobDescriptor {
  url: string;
  sha256: string;
  size: number;
  type: string;
  uploaded: number;
  /** Additional NIP-94 file metadata tags. */
  nip94?: Nip94Tag[];
}

export function buildUploadRouter(
  db: Client,
  storage: IBlobStorage,
  config: Config,
  runtime: ServerRuntime,
): Hono<{ Variables: BlossomVariables }> {
  const app = new Hono<{ Variables: BlossomVariables }>();

  // Hono routes HEAD requests through GET handlers (app.on("HEAD",...) is not
  // supported). We register this as GET /upload and check the method inside.
  // PUT /upload (actual upload) is registered separately below.
  app.get("/upload", async (ctx) => {
    if (!config.upload.enabled) {
      return errorResponse(ctx, 403, "Uploads are disabled on this server");
    }

    let auth: ReturnType<typeof requireAuth> | undefined;
    if (config.upload.requireAuth) {
      try {
        auth = requireAuth(ctx, "upload");
      } catch (err) {
        if (err instanceof HTTPException) {
          return errorResponse(ctx, err.status as 401 | 403, err.message);
        }
        throw err;
      }
    }

    if (isAuthPubkeyBanned(ctx, runtime.moderation)) {
      return rejectBannedPubkey(ctx);
    }

    const xSha256 = ctx.req.header("x-sha-256")?.toLowerCase() ?? null;
    if (xSha256 && !/^[0-9a-f]{64}$/.test(xSha256)) {
      return errorResponse(ctx, 400, "Invalid X-SHA-256 header format");
    }
    if (xSha256 && (await runtime.moderation.isHashBanned(xSha256))) {
      return rejectBlockedBlob(ctx);
    }
    if (auth && xSha256) {
      try {
        requireXTag(auth, xSha256);
      } catch (err) {
        if (err instanceof HTTPException) {
          return errorResponse(ctx, err.status as 403, err.message);
        }
        throw err;
      }
    }
    const xContentType = ctx.req.header("x-content-type") ??
      "application/octet-stream";
    const xContentLength = ctx.req.header("x-content-length");

    if (!xContentLength) {
      return errorResponse(ctx, 411, "Missing X-Content-Length header");
    }

    if (!/^\d+$/.test(xContentLength)) {
      return errorResponse(ctx, 400, "Invalid X-Content-Length header");
    }
    const size = Number(xContentLength);
    if (!Number.isSafeInteger(size)) {
      return errorResponse(ctx, 400, "Invalid X-Content-Length header");
    }

    if (size > config.upload.maxSize) {
      return errorResponse(
        ctx,
        413,
        `File too large. Maximum allowed size is ${config.upload.maxSize} bytes`,
      );
    }

    const preflightPubkey = ctx.get("auth")?.pubkey;
    const rule = getFileRule(
      { mimeType: xContentType, pubkey: preflightPubkey },
      runtime.rules.current(),
      config.upload.requirePubkeyInRule,
    );
    if (!rule) {
      if (config.upload.requirePubkeyInRule) {
        return errorResponse(
          ctx,
          401,
          "Pubkey not authorized by any storage rule",
        );
      }
      return errorResponse(
        ctx,
        415,
        `Server does not accept ${xContentType} blobs`,
      );
    }

    if (getPool().available === 0) {
      return errorResponse(ctx, 503, "Server busy, try again later");
    }

    // If hash provided and blob already exists, signal upload can be skipped
    if (xSha256 && (await hasBlob(db, xSha256))) {
      return ctx.body(null, 200, { "X-Reason": "Blob already exists (dedup)" });
    }

    return ctx.body(null, 200);
  });

  app.put("/upload", async (ctx) => {
    const reqId = ulid();
    const debugPrefix = `[upload:${reqId}]`;

    if (!config.upload.enabled) {
      debug(debugPrefix, "rejected: uploads disabled");
      return errorResponse(ctx, 403, "Uploads are disabled on this server");
    }

    let auth: ReturnType<typeof requireAuth> | undefined;
    if (config.upload.requireAuth) {
      try {
        auth = requireAuth(ctx, "upload");
      } catch (err) {
        const msg = err instanceof HTTPException ? err.message : String(err);
        debug(debugPrefix, `rejected: auth failed — ${msg}`);
        if (err instanceof HTTPException) {
          return errorResponse(ctx, err.status as 401 | 403, err.message);
        }
        throw err;
      }
    }

    debug(
      debugPrefix,
      `PUT /upload — pubkey=${auth?.pubkey?.slice(0, 8) ?? "anon"}`,
    );

    if (isAuthPubkeyBanned(ctx, runtime.moderation)) {
      debug(debugPrefix, "rejected: pubkey is banned");
      return rejectBannedPubkey(ctx);
    }

    const contentLengthHeader = ctx.req.header("content-length");
    if (!contentLengthHeader) {
      await ctx.req.raw.body?.cancel();
      debug(debugPrefix, "rejected: missing Content-Length");
      return errorResponse(ctx, 411, "Content-Length header required");
    }

    const contentLength = parseInt(contentLengthHeader, 10);
    if (isNaN(contentLength) || contentLength < 0) {
      await ctx.req.raw.body?.cancel();
      debug(
        debugPrefix,
        `rejected: invalid Content-Length "${contentLengthHeader}"`,
      );
      return errorResponse(ctx, 400, "Invalid Content-Length header");
    }

    if (contentLength > config.upload.maxSize) {
      await ctx.req.raw.body?.cancel();
      debug(
        debugPrefix,
        `rejected: file too large — ${contentLength} > ${config.upload.maxSize} bytes`,
      );
      return errorResponse(
        ctx,
        413,
        `File too large. Maximum allowed size is ${config.upload.maxSize} bytes`,
      );
    }

    const contentType = ctx.req.header("content-type") ??
      "application/octet-stream";
    const mimeType = contentType.split(";")[0].trim();

    const mimeRule = getFileRule(
      { mimeType, pubkey: auth?.pubkey },
      runtime.rules.current(),
      config.upload.requirePubkeyInRule,
    );
    if (!mimeRule) {
      await ctx.req.raw.body?.cancel();
      debug(
        debugPrefix,
        `rejected: no storage rule matches — mime=${mimeType}`,
      );
      if (config.upload.requirePubkeyInRule) {
        return errorResponse(
          ctx,
          401,
          "Pubkey not authorized by any storage rule",
        );
      }
      return errorResponse(
        ctx,
        415,
        `Server does not accept ${mimeType} blobs`,
      );
    }

    const xSha256 = ctx.req.header("x-sha-256")?.toLowerCase() ?? null;
    if (xSha256 && !/^[0-9a-f]{64}$/.test(xSha256)) {
      await ctx.req.raw.body?.cancel();
      debug(debugPrefix, `rejected: invalid X-SHA-256 format — "${xSha256}"`);
      return errorResponse(ctx, 400, "Invalid X-SHA-256 header format");
    }

    // A declared hash with a local ban is rejected before any body bytes are read.
    if (xSha256 && (await runtime.moderation.isHashBanned(xSha256))) {
      debug(debugPrefix, `rejected: declared hash is banned — ${xSha256.slice(0, 8)}`);
      return rejectBlockedBlob(ctx);
    }

    // BUD-11: if the client provided X-SHA-256, validate its required x scope
    // upfront. If X-SHA-256 is absent, defer the x-tag check until after the
    // worker resolves the actual hash (step 9).
    if (auth && xSha256) {
      try {
        requireXTag(auth, xSha256);
      } catch (err) {
        await ctx.req.raw.body?.cancel();
        const msg = err instanceof HTTPException ? err.message : String(err);
        debug(debugPrefix, `rejected: x-tag check failed — ${msg}`);
        if (err instanceof HTTPException) {
          return errorResponse(ctx, err.status as 403, err.message);
        }
        throw err;
      }
    }

    // Derive file extension from MIME type — used for on-disk filename and URL
    const ext = mimeToExt(mimeType);

    // A stored row for the declared hash makes this a dedup candidate. Ownership is
    // granted only after the worker hashes the body, so a body that cannot be the
    // blob is refused unread: a different length cannot produce the declared hash.
    let dedupExisting: BlobRecord | null = null;
    if (xSha256) {
      const existing = await getBlob(db, xSha256);
      if (existing) {
        if (contentLength !== existing.size) {
          await ctx.req.raw.body?.cancel();
          debug(debugPrefix, `rejected: dedup size mismatch — ${contentLength} != ${existing.size}`);
          return errorResponse(
            ctx,
            409,
            `Hash mismatch: declared ${xSha256}, body is ${contentLength} bytes but the stored blob is ${existing.size} bytes`,
          );
        }
        dedupExisting = existing;
      }
    }

    // A null body with a zero-byte dedup candidate is the whole blob (Content-Length already
    // equals the stored size), so it is verified like any upload: as an empty stream.
    const body = ctx.req.raw.body ??
      (dedupExisting?.size === 0 ? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }) : null);
    if (!body) {
      debug(debugPrefix, "rejected: empty request body");
      return errorResponse(ctx, 400, "Request body is empty");
    }

    const pool = getPool();
    if (pool.available === 0) {
      await body.cancel();
      debug(debugPrefix, "rejected: all upload workers busy");
      return errorResponse(
        ctx,
        503,
        "Server busy. All upload workers are occupied. Try again shortly.",
      );
    }

    const session = await storage.beginWrite(contentLength);

    debug(
      debugPrefix,
      `dispatching to worker — size=${contentLength} mime=${mimeType} sha256=${xSha256?.slice(0, 8) ?? "unknown"}`,
    );

    // Stream-side size cap: the Content-Length check above only validates
    // the DECLARED size — a client can lie and stream more. The guard errors
    // the stream the moment the cap is exceeded; the worker classifies it as
    // BYTE_LIMIT and we map it to 413 below. A dedup candidate is capped at the
    // stored size: more bytes than the blob has cannot share its hash, so that
    // case is a mismatch (409) rather than a size-limit rejection.
    //
    // A no-progress bound sits beside the cap: a client that stops sending must not
    // hold its worker slot.
    const { bodyIdleTimeout } = config.upload;
    const stalledReason = `Request body stalled: no data received for ${bodyIdleTimeout}ms`;
    const cappedBody = withBodyDeadline(body, {
      idleMs: bodyIdleTimeout,
      idleReason: stalledReason,
    }).pipeThrough(byteCapGuard(dedupExisting ? dedupExisting.size : config.upload.maxSize));

    const jobPromise = pool.dispatch(
      cappedBody,
      session.tmpPath,
      contentLength,
      xSha256,
    );
    if (!jobPromise) {
      // Race condition: another request claimed the last worker between
      // pool.available check and dispatch(). Rare but safe to handle.
      await cappedBody.cancel().catch(() => {});
      await storage.abortWrite(session).catch(() => {});
      debug(
        debugPrefix,
        "rejected: worker race — all workers claimed before dispatch",
      );
      return errorResponse(
        ctx,
        503,
        "Server busy. All upload workers are occupied. Try again shortly.",
      );
    }

    let hash: string;
    let size: number;
    try {
      debug(
        debugPrefix,
        `awaiting worker result hash=${xSha256?.slice(0, 8) ?? "pending"}`,
      );
      ({ hash, size } = await jobPromise);
      debug(
        debugPrefix,
        `worker complete — hash=${hash.slice(0, 8)} size=${size}`,
      );
    } catch (err) {
      // Worker already deleted session.tmpPath on failure — abortWrite is a no-op.
      await storage.abortWrite(session).catch(() => {});
      const msg = err instanceof Error ? err.message : "Upload failed";
      debug(debugPrefix, `worker error — ${msg}`);
      if (err instanceof WorkerJobError && err.errorType === "HASH_MISMATCH") {
        return errorResponse(ctx, 409, msg);
      }
      if (err instanceof WorkerJobError && err.errorType === "BYTE_LIMIT") {
        if (dedupExisting) {
          return errorResponse(
            ctx,
            409,
            `Hash mismatch: declared ${xSha256}, body exceeds the stored size of ${dedupExisting.size} bytes`,
          );
        }
        return errorResponse(
          ctx,
          413,
          `File too large. Maximum allowed size is ${config.upload.maxSize} bytes`,
        );
      }
      if (msg.includes(BODY_IDLE_TIMEOUT_ERROR)) return errorResponse(ctx, 408, stalledReason);
      return errorResponse(ctx, 400, msg);
    }

    if (auth && !xSha256) {
      try {
        requireXTag(auth, hash);
      } catch (err) {
        const msg = err instanceof HTTPException ? err.message : String(err);
        debug(debugPrefix, `rejected: deferred x-tag check failed — ${msg}`);
        try {
          await storage.abortWrite(session);
        } catch (cleanupErr) {
          const cleanupMsg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          console.error(`${debugPrefix} failed to remove unauthorized staged upload ${session.tmpPath}: ${cleanupMsg}`);
          throw cleanupErr;
        }
        if (err instanceof HTTPException) {
          return errorResponse(ctx, err.status as 403, err.message);
        }
        throw err;
      }
    }

    // Moderation: banned content is discarded before it is committed.
    if (await runtime.moderation.isHashBanned(hash)) {
      debug(debugPrefix, `rejected: blob is banned — ${hash.slice(0, 8)}`);
      try {
        await storage.abortWrite(session);
      } catch (cleanupErr) {
        const cleanupMsg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        console.error(`${debugPrefix} failed to remove blocked staged upload ${session.tmpPath}: ${cleanupMsg}`);
        throw cleanupErr;
      }
      return errorResponse(ctx, 403, BLOB_BLOCKED_REASON);
    }

    const blobType = mimeType !== "application/octet-stream" ? mimeType : null;
    // One stored file per hash. The lease serializes same-hash uploads in this process: the
    // request that finds no row commits its staged bytes and fixes the type and URL; any other
    // discards its staged bytes and returns the stored descriptor.
    const { record: blobRecord, status } = await withBlobLock(db, hash, async () => {
      const stored = await getBlob(db, hash);
      if (stored) {
        debug(debugPrefix, `duplicate upload — returning stored blob ${hash.slice(0, 8)}`);
        try {
          await storage.abortWrite(session);
        } catch (cleanupErr) {
          // → 500, like the deferred x-tag and ban paths above.
          console.error(
            `${debugPrefix} failed to remove staged duplicate upload ${session.tmpPath}: ${
              cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
            }`,
          );
          throw cleanupErr;
        }
        // The body hashed to the stored hash, so an authenticated caller proved possession.
        // A stored record never moves `accessed` backwards; the touch records this upload as an access.
        if (auth && !(await isOwner(db, stored.sha256, auth.pubkey))) await insertBlob(db, stored, auth.pubkey);
        await touchBlob(db, hash, Math.floor(Date.now() / 1000));
        return { record: stored, status: 200 as const };
      }

      const dim = await extractDimensions(session.tmpPath, blobType);
      debug(debugPrefix, `dim=${dim ?? "none"}`);

      debug(debugPrefix, `commitWrite start hash=${hash} ext=${ext}`);
      const t0 = Date.now();
      try {
        await storage.commitWrite(session, hash, ext);
        const t1 = Date.now();
        debug(debugPrefix, `commitWrite complete elapsed=${t1 - t0}ms`);
      } catch (err) {
        await storage.abortWrite(session).catch(() => {});
        throw err;
      }

      const now = Math.floor(Date.now() / 1000);
      const candidate: BlobRecord = {
        sha256: hash,
        size,
        type: blobType,
        uploaded: now,
        nip94: optionalNip94Tags({ dim }),
      };
      debug(debugPrefix, `insertBlob start hash=${hash}`);
      const t2 = Date.now();
      await insertBlob(db, candidate, auth?.pubkey ?? "anonymous");
      const t3 = Date.now();
      debug(debugPrefix, `insertBlob complete elapsed=${t3 - t2}ms`);
      return { record: candidate, status: 201 as const };
    });

    debug(
      debugPrefix,
      `upload complete — ${hash} (${blobRecord.size} bytes, ${blobRecord.type ?? "application/octet-stream"})`,
    );
    const baseUrl = getBaseUrl(ctx.req.raw, config.publicDomain);
    const url = getBlobUrl(blobRecord.sha256, blobRecord.type, baseUrl);
    const type = blobRecord.type ?? "application/octet-stream";
    return ctx.json(
      {
        url,
        sha256: blobRecord.sha256,
        size: blobRecord.size,
        type,
        uploaded: blobRecord.uploaded,
        nip94: nip94Tags({
          url,
          sha256: blobRecord.sha256,
          size: blobRecord.size,
          type,
          tags: blobRecord.nip94,
        }),
      } satisfies BlobDescriptor,
      status,
    );
  });

  return app;
}
