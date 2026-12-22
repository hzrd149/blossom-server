/**
 * BUD-04: PUT /mirror — Mirror a blob from a remote URL
 *
 * Pipeline (main thread unless noted):
 *   1.  config.mirror.enabled check → 403
 *   2.  BUD-11 auth check (t="upload") → 401/403; banned pubkey → 403
 *   3.  Parse JSON body { url } → 400
 *   4.  Validate URL scheme (http/https only) → 400
 *   5.  Pre-fetch pubkey allowlist and worker-capacity checks; requested hash
 *       (URL path or single auth x tag) banned → 403
 *   6.  SSRF guard per fetch hop: literal-IP check (full IPv4/IPv6 incl.
 *       IPv4-mapped/NAT64/6to4/ULA/link-local) + resolve-then-validate of
 *       A/AAAA records; redirects followed manually (≤ 3 hops, re-validated
 *       each hop) → 400 on disallowed target, 502 on redirect excess
 *   7.  Outbound fetch (manual redirects) bounded by connect timeout, aborted when the
 *       client disconnects → 502 on error/timeout
 *   8.  Non-2xx origin response → 502
 *   9.  Content-Length > maxSize → 413 (body never streamed to worker)
 *  10.  Content-Type allowlist check → 415
 *  11.  Dispatch response.body to upload worker (zero-copy stream transfer), bounded by
 *       bodyIdleTimeout (no data from the origin) and bodyTimeout (whole transfer)
 *       → null (race) → 503, a cut body → 502
 *  12.  Await { hash, size } from worker
 *  13.  BUD-11 x-tag verification (post-hash, strict):
 *         - Auth present + 0 x tags → 403 (x tag is REQUIRED for PUT /mirror)
 *         - Auth present + x tags present but none matches hash → 403
 *  13b. Downloaded hash banned → 403
 *  14.  Dedup guard, under the hash's lease: if the blob is stored, discard the staged
 *       bytes, grant ownership and return the stored descriptor
 *  15.  Atomic Deno.rename(tmpPath → <storageDir>/<hash>[.<ext>])
 *  16.  insertBlob() — metadata write
 *  17.  Return BlobDescriptor JSON 200
 *
 * Spam / overload protection layers:
 *   L1 — Pre-fetch pool check: no TCP connection opened when workers are full
 *   L2 — DNS/connect timeout: origins that hang before their headers release worker
 *       slots, as does a client that disconnects; bodyIdleTimeout cuts an origin
 *       that stops sending after its headers
 *   L3 — Content-Length gate: 413 before any body bytes flow to the worker
 *   L4 — No-queue pool policy: dispatch() → null → 503, zero accumulation
 */

import { Hono } from "@hono/hono";
import { HTTPException } from "@hono/hono/http-exception";
import type { Client } from "@libsql/client";
import { lookup } from "node:dns/promises";
import { ulid } from "@std/ulid";
import { getBlob, insertBlob, isOwner } from "../db/blobs.ts";
import { requireAuth } from "../middleware/auth.ts";
import type { BlossomVariables } from "../middleware/auth.ts";
import { debug } from "../middleware/debug.ts";
import { errorResponse } from "../middleware/errors.ts";
import { withBlobLock } from "../storage/blob-lock.ts";
import type { IBlobStorage, WriteSession } from "../storage/interface.ts";
import { getPool, WorkerJobError } from "../workers/pool.ts";
import { BODY_IDLE_TIMEOUT_ERROR, BODY_TOTAL_TIMEOUT_ERROR, byteCapGuard, withBodyDeadline } from "../utils/streams.ts";
import type { Config } from "../config/schema.ts";
import type { ServerRuntime } from "../runtime.ts";
import { mimeToExt } from "../utils/mime.ts";
import { type Nip94Tag, nip94Tags, optionalNip94Tags } from "../utils/nip94.ts";
import { getBaseUrl, getBlobUrl } from "../utils/url.ts";
import { getFileRule, pubkeyAllowedByRules } from "../prune/rules.ts";
import { extractDimensions } from "../optimize/dimensions.ts";
import { checkLiteralHost, parseIPv4, parseIPv6, validateResolvedRecords } from "../utils/ip-guard.ts";
import { BLOB_BLOCKED_REASON, isAuthPubkeyBanned, rejectBannedPubkey, rejectBlockedBlob } from "./moderation-guard.ts";

const SHA256_IN_PATH_RE = /([0-9a-f]{64})(?:\.[a-z0-9]{1,10})?\/?$/i;

/**
 * The hash a mirror request asks for, known before fetching: the hash at the end of the URL
 * path (Blossom blob URLs), otherwise the single x tag of the auth event. Null when unknown.
 */
export function requestedMirrorHash(url: URL, auth: { tags: string[][] } | undefined): string | null {
  const fromPath = SHA256_IN_PATH_RE.exec(url.pathname)?.[1]?.toLowerCase();
  if (fromPath) return fromPath;
  const xTags = auth?.tags.filter((t) => t[0] === "x" && /^[0-9a-f]{64}$/.test(t[1] ?? "")) ?? [];
  return xTags.length === 1 ? xTags[0][1] : null;
}

/** BUD-02 Blob Descriptor (same shape as upload route) */
interface BlobDescriptor {
  url: string;
  sha256: string;
  size: number;
  type: string;
  uploaded: number;
  /** Additional NIP-94 file metadata tags. */
  nip94?: Nip94Tag[];
}

/**
 * Full SSRF guard for a mirror target hostname.
 *
 * 1. Literal-IP check — every IPv4/IPv6 spelling, including IPv4-mapped,
 *    IPv4-compatible, NAT64, 6to4, ULA and link-local encodings
 *    (see utils/ip-guard.ts for the full matrix).
 * 2. Resolve-then-validate — reject when ANY A/AAAA record for the hostname
 *    points at a non-public address. This closes the "hostname that
 *    statically resolves to an internal address" class of SSRF. A DNS rebind
 *    between this check and the fetch itself is a documented residual race —
 *    Deno's fetch cannot pin a resolved address.
 *
 * Returns an error string when disallowed, or null when OK. Lookup failures
 * throw so callers fail closed rather than fetching an unvalidated hostname.
 */
async function checkSsrf(
  hostname: string,
  lookupHost: MirrorNetwork["lookup"],
): Promise<string | null> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  const isLiteral = parseIPv4(bare) !== null || parseIPv6(bare) !== null;
  if (isLiteral) {
    const reason = checkLiteralHost(bare);
    return reason ? `Mirror URL points to a non-public address: ${hostname} (${reason})` : null;
  }
  const records = await lookupHost(bare);
  if (records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${hostname}`);
  }
  const reason = validateResolvedRecords(
    records.filter((record) => record.family === 4).map((record) => record.address),
    records.filter((record) => record.family === 6).map((record) => record.address),
  );
  return reason ? `Mirror URL ${reason}` : null;
}

/** Maximum redirect hops followed on a mirror fetch (each hop re-validated). */
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface LookupAddress {
  address: string;
  family: number;
}

export interface MirrorNetwork {
  lookup(hostname: string): Promise<LookupAddress[]>;
  fetch(input: string, init: RequestInit): Promise<Response>;
}

export class MirrorFetchError extends Error {
  constructor(
    public readonly status: 400 | 502,
    message: string,
  ) {
    super(message);
    this.name = "MirrorFetchError";
  }
}

const DEFAULT_MIRROR_NETWORK: MirrorNetwork = {
  lookup: (hostname) => lookup(hostname, { all: true, verbatim: true }),
  fetch: (input, init) => fetch(input, init),
};

/**
 * Single validated fetch attempt with the connect-timeout race. The timeout
 * covers both DNS validation and receipt of response headers.
 *
 * `requestSignal` is the client's own request signal: when it aborts (the
 * client dropped its connection), the origin fetch is aborted with it.
 */
async function fetchWithConnectTimeout(
  url: URL,
  connectTimeoutMs: number,
  network: MirrorNetwork,
  requestSignal?: AbortSignal,
): Promise<Response> {
  const connectAbort = new AbortController();
  // The caller's request signal is chained in: a client that drops its connection ends the origin fetch, here and for the body read later.
  const signal = requestSignal ? AbortSignal.any([connectAbort.signal, requestSignal]) : connectAbort.signal;
  const fetchPromise = (async () => {
    const ssrfError = await checkSsrf(url.hostname, network.lookup);
    if (ssrfError) throw new MirrorFetchError(400, ssrfError);
    if (signal.aborted) throw signal.reason;
    return await network.fetch(url.toString(), {
      redirect: "manual",
      signal,
    });
  })();
  if (connectTimeoutMs <= 0) return await fetchPromise;

  let connectTimerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    connectTimerId = setTimeout(() => {
      const error = new MirrorFetchError(
        502,
        `Origin server did not respond within ${connectTimeoutMs}ms`,
      );
      connectAbort.abort(error);
      reject(error);
    }, connectTimeoutMs);
  });
  try {
    fetchPromise.catch(() => {});
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (connectTimerId) clearTimeout(connectTimerId);
  }
}

/** Fetch a mirror origin while re-validating every redirect destination. `requestSignal` aborts every hop when the client disconnects. */
export async function fetchMirrorOrigin(
  initialUrl: URL,
  connectTimeoutMs: number,
  network: MirrorNetwork = DEFAULT_MIRROR_NETWORK,
  requestSignal?: AbortSignal,
): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const response = await fetchWithConnectTimeout(
      currentUrl,
      connectTimeoutMs,
      network,
      requestSignal,
    );
    if (!REDIRECT_STATUSES.has(response.status)) return response;

    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) {
      throw new MirrorFetchError(
        502,
        `Origin server returned ${response.status} without a Location header`,
      );
    }
    const next = new URL(location, currentUrl);
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new MirrorFetchError(
        400,
        `Redirect to unsupported URL scheme: ${next.protocol}. Only http and https are allowed`,
      );
    }
    currentUrl = next;
  }
  throw new MirrorFetchError(
    502,
    `Origin server redirect chain exceeded ${MAX_REDIRECT_HOPS} hops`,
  );
}

export function buildMirrorRouter(
  db: Client,
  storage: IBlobStorage,
  config: Config,
  runtime: ServerRuntime,
): Hono<{ Variables: BlossomVariables }> {
  const app = new Hono<{ Variables: BlossomVariables }>();

  app.put("/mirror", async (ctx) => {
    const reqId = ulid();
    const debugPrefix = `[mirror:${reqId}]`;

    if (!config.mirror.enabled) {
      debug(debugPrefix, "rejected: mirroring disabled");
      return errorResponse(ctx, 403, "Mirroring is disabled on this server");
    }

    let auth: ReturnType<typeof requireAuth> | undefined;
    if (config.mirror.requireAuth) {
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
    } else {
      // Auth is optional — capture it if present for owner registration
      auth = ctx.get("auth");
    }

    if (isAuthPubkeyBanned(ctx, runtime.moderation)) {
      debug(debugPrefix, "rejected: pubkey is banned");
      return rejectBannedPubkey(ctx);
    }

    let mirrorUrl: URL;
    try {
      const body = (await ctx.req.json()) as { url?: unknown };
      if (!body.url || typeof body.url !== "string") {
        debug(debugPrefix, "rejected: missing url field in body");
        return errorResponse(
          ctx,
          400,
          'Request body must be a JSON object with a "url" string field',
        );
      }
      mirrorUrl = new URL(body.url);
    } catch {
      debug(debugPrefix, "rejected: invalid JSON body");
      return errorResponse(
        ctx,
        400,
        "Invalid request body: expected JSON { url: string }",
      );
    }

    debug(
      debugPrefix,
      `PUT /mirror — url=${mirrorUrl.toString()} pubkey=${auth?.pubkey?.slice(0, 8) ?? "anon"}`,
    );

    if (mirrorUrl.protocol !== "http:" && mirrorUrl.protocol !== "https:") {
      debug(
        debugPrefix,
        `rejected: unsupported scheme — ${mirrorUrl.protocol}`,
      );
      return errorResponse(
        ctx,
        400,
        `Unsupported URL scheme: ${mirrorUrl.protocol}. Only http and https are allowed`,
      );
    }

    // Pre-fetch allowlist gate: with requirePubkeyInRule, a non-allowlisted
    // uploader must be rejected BEFORE the origin fetch — otherwise they can
    // make the server issue outbound requests it would never store for them.
    if (
      config.upload.requirePubkeyInRule &&
      !pubkeyAllowedByRules(auth?.pubkey, runtime.rules.current(), true)
    ) {
      debug(
        debugPrefix,
        `rejected: pubkey not authorized by any storage rule (pre-fetch)`,
      );
      return errorResponse(
        ctx,
        401,
        "Pubkey not authorized by any storage rule",
      );
    }

    // Moderation: refuse a requested hash that is banned before any outbound fetch.
    const requestedHash = requestedMirrorHash(mirrorUrl, auth);
    if (requestedHash && (await runtime.moderation.isHashBanned(requestedHash))) {
      debug(debugPrefix, `rejected: requested blob is blocked — ${requestedHash.slice(0, 8)} (pre-fetch)`);
      return rejectBlockedBlob(ctx);
    }

    if (getPool().available === 0) {
      debug(debugPrefix, "rejected: all upload workers busy (pre-fetch)");
      return errorResponse(
        ctx,
        503,
        "Server busy. All upload workers are occupied. Try again shortly.",
      );
    }

    debug(
      debugPrefix,
      `fetching origin url=${mirrorUrl.toString()} connectTimeout=${config.mirror.connectTimeout}ms bodyIdleTimeout=${config.mirror.bodyIdleTimeout}ms bodyTimeout=${config.mirror.bodyTimeout}ms`,
    );
    const t0 = Date.now();
    let originResponse: Response;
    try {
      originResponse = await fetchMirrorOrigin(
        mirrorUrl,
        config.mirror.connectTimeout,
        DEFAULT_MIRROR_NETWORK,
        ctx.req.raw.signal,
      );
      const t1 = Date.now();
      debug(
        debugPrefix,
        `origin responded status=${originResponse.status} elapsed=${t1 - t0}ms`,
      );
    } catch (err) {
      const t1 = Date.now();
      // Normalise error message — DOMException.message can be empty.
      const reason = err instanceof Error ? err.message || `Fetch aborted (${err.name})` : `Failed to fetch from origin: ${String(err)}`;
      debug(debugPrefix, `fetch failed elapsed=${t1 - t0}ms — ${reason}`);
      if (err instanceof MirrorFetchError) {
        return errorResponse(ctx, err.status, reason);
      }
      return errorResponse(ctx, 502, reason);
    }

    if (!originResponse.ok) {
      await originResponse.body?.cancel();
      debug(
        debugPrefix,
        `rejected: origin ${originResponse.status} ${originResponse.statusText}`,
      );
      return errorResponse(
        ctx,
        502,
        `Origin server returned ${originResponse.status} ${originResponse.statusText}`,
      );
    }

    const contentLengthHeader = originResponse.headers.get("content-length");
    const contentLength = contentLengthHeader ? parseInt(contentLengthHeader, 10) : null;
    if (
      contentLength !== null && !isNaN(contentLength) &&
      contentLength > config.upload.maxSize
    ) {
      await originResponse.body?.cancel();
      debug(
        debugPrefix,
        `rejected: remote blob too large — ${contentLength} > ${config.upload.maxSize} bytes`,
      );
      return errorResponse(
        ctx,
        413,
        `Remote blob too large. Maximum allowed size is ${config.upload.maxSize} bytes`,
      );
    }

    const rawContentType = originResponse.headers.get("content-type") ??
      "application/octet-stream";
    const mimeType = rawContentType.split(";")[0].trim() ||
      "application/octet-stream";

    debug(
      debugPrefix,
      `origin content-type=${mimeType} content-length=${contentLength ?? "unknown"}`,
    );

    const mimeRule = getFileRule(
      { mimeType, pubkey: auth?.pubkey },
      runtime.rules.current(),
      config.upload.requirePubkeyInRule,
    );
    if (!mimeRule) {
      await originResponse.body?.cancel();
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

    const body = originResponse.body;
    if (!body) {
      debug(debugPrefix, "rejected: origin returned empty body");
      return errorResponse(ctx, 502, "Origin server returned an empty body");
    }

    let session: WriteSession;
    try {
      session = await storage.beginWrite(contentLength);
    } catch (err) {
      await body.cancel().catch(() => {});
      throw err;
    }

    // Bound the time the origin body may hold a worker slot. The idle bound cuts an origin that stops sending; bodyTimeout,
    // when set, caps the whole transfer. connectTimeout stays separate so large blobs are not aborted by the connection timeout.
    const { bodyIdleTimeout, bodyTimeout } = config.mirror;
    const streamForWorker = withBodyDeadline(body, {
      idleMs: bodyIdleTimeout,
      idleReason: `Origin server did not send data within ${bodyIdleTimeout}ms`,
      totalMs: bodyTimeout,
      totalReason: `Body transfer from origin exceeded ${bodyTimeout}ms`,
    });

    const pool = getPool();

    debug(
      debugPrefix,
      `dispatching to worker — size=${contentLength ?? "unknown"} mime=${mimeType}`,
    );

    // Pass null as xSha256 — the hash is unknown pre-download. The x-tag
    // verification happens post-hash (step 13) after the worker returns.
    // Stream-side size cap — the origin's Content-Length gate only validated
    // the DECLARED size; a malicious origin can lie and stream more.
    const cappedStream = streamForWorker.pipeThrough(
      byteCapGuard(config.upload.maxSize),
    );
    const jobPromise = pool.dispatch(
      cappedStream,
      session.tmpPath,
      contentLength,
      null,
    );
    if (!jobPromise) {
      // Race: another request claimed the last worker between step 6 and now.
      await cappedStream.cancel().catch(() => {});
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
    debug(debugPrefix, "awaiting worker result");
    try {
      ({ hash, size } = await jobPromise);
      debug(
        debugPrefix,
        `worker complete — hash=${hash.slice(0, 8)} size=${size}`,
      );
    } catch (err) {
      // Worker already deleted session.tmpPath on failure.
      await storage.abortWrite(session).catch(() => {});
      const errText = err instanceof Error ? err.message : String(err);
      if (errText.includes(BODY_IDLE_TIMEOUT_ERROR) || errText.includes(BODY_TOTAL_TIMEOUT_ERROR)) {
        const reason = errText.includes(BODY_IDLE_TIMEOUT_ERROR)
          ? `Origin server did not send data within ${config.mirror.bodyIdleTimeout}ms`
          : `Body transfer from origin exceeded ${config.mirror.bodyTimeout}ms`;
        debug(debugPrefix, `worker error — ${reason}`);
        return errorResponse(ctx, 502, reason);
      }
      if (ctx.req.raw.signal.aborted) debug(debugPrefix, "worker error — the client disconnected during the transfer");
      const errMsg = errText || "Mirror failed";
      debug(debugPrefix, `worker error — ${errMsg}`);
      if (err instanceof WorkerJobError && err.errorType === "BYTE_LIMIT") {
        return errorResponse(
          ctx,
          413,
          `Remote blob too large. Maximum allowed size is ${config.upload.maxSize} bytes`,
        );
      }
      return errorResponse(ctx, 502, errMsg);
    }

    if (auth) {
      const xTags = auth.tags.filter((t) => t[0] === "x");
      if (xTags.length === 0) {
        await storage.abortWrite(session).catch(() => {});
        debug(
          debugPrefix,
          `rejected: auth event missing x tag for hash=${hash.slice(0, 8)}`,
        );
        return errorResponse(
          ctx,
          403,
          "Auth event is missing required x tag for PUT /mirror",
        );
      }
      if (!xTags.some((t) => t[1] === hash)) {
        await storage.abortWrite(session).catch(() => {});
        debug(
          debugPrefix,
          `rejected: x tag mismatch — hash=${hash.slice(0, 8)} not in auth tags`,
        );
        return errorResponse(
          ctx,
          403,
          `Auth token does not authorize mirroring blob ${hash}`,
        );
      }
    }

    // Moderation: the downloaded content is checked again (the origin may serve other bytes).
    if (await runtime.moderation.isHashBanned(hash)) {
      await storage.abortWrite(session).catch(() => {});
      debug(debugPrefix, `rejected: blob is banned — ${hash.slice(0, 8)}`);
      return errorResponse(ctx, 403, BLOB_BLOCKED_REASON);
    }

    const ext = mimeToExt(mimeType);

    // Use one lookup for both existence and descriptor data. A separate
    // hasBlob() check creates a race where the row can disappear after the temp
    // file is discarded but before getBlob() returns.
    // The lease covers the re-read and the ownership grant, so a DELETE or prune
    // of this hash in this process cannot remove the row and its file in between
    // and leave a re-created row without its file. A row that is already gone
    // falls through and the verified bytes are committed below.
    const existing = await withBlobLock(db, hash, async () => {
      const stored = await getBlob(db, hash);
      if (!stored) return null;
      await storage.abortWrite(session).catch(() => {});
      if (auth && !(await isOwner(db, hash, auth.pubkey))) {
        await insertBlob(db, stored, auth.pubkey);
      }
      return stored;
    });
    if (existing) {
      debug(
        debugPrefix,
        `dedup hit — returning existing blob ${hash.slice(0, 8)}`,
      );
      const baseUrl = getBaseUrl(ctx.req.raw, config.publicDomain);
      const url = getBlobUrl(existing.sha256, existing.type, baseUrl);
      const type = existing.type ?? "application/octet-stream";
      return ctx.json(
        {
          url,
          sha256: existing.sha256,
          size: existing.size,
          type,
          uploaded: existing.uploaded,
          nip94: nip94Tags({
            url,
            sha256: existing.sha256,
            size: existing.size,
            type,
            tags: existing.nip94,
          }),
        } satisfies BlobDescriptor,
      );
    }

    const blobType = mimeType !== "application/octet-stream" ? mimeType : null;
    const dim = await extractDimensions(session.tmpPath, blobType);
    debug(debugPrefix, `dim=${dim ?? "none"}`);

    debug(debugPrefix, `commitWrite start hash=${hash} ext=${ext}`);
    const t2 = Date.now();
    try {
      await storage.commitWrite(session, hash, ext);
      const t3 = Date.now();
      debug(debugPrefix, `commitWrite complete elapsed=${t3 - t2}ms`);
    } catch (err) {
      await storage.abortWrite(session).catch(() => {});
      throw err;
    }

    const now = Math.floor(Date.now() / 1000);
    const blobRecord = {
      sha256: hash,
      size,
      type: blobType,
      uploaded: now,
      nip94: optionalNip94Tags({ dim }),
    };
    debug(debugPrefix, `insertBlob start hash=${hash}`);
    const t4 = Date.now();
    await insertBlob(db, blobRecord, auth?.pubkey ?? "anonymous");
    const t5 = Date.now();
    debug(debugPrefix, `insertBlob complete elapsed=${t5 - t4}ms`);

    debug(
      debugPrefix,
      `mirror complete — ${hash} (${size} bytes, ${blobRecord.type ?? "application/octet-stream"})`,
    );
    const baseUrl = getBaseUrl(ctx.req.raw, config.publicDomain);
    const url = getBlobUrl(hash, blobRecord.type, baseUrl);
    const type = blobRecord.type ?? "application/octet-stream";
    return ctx.json(
      {
        url,
        sha256: hash,
        size,
        type,
        uploaded: now,
        nip94: nip94Tags({
          url,
          sha256: hash,
          size,
          type,
          tags: blobRecord.nip94,
        }),
      } satisfies BlobDescriptor,
    );
  });

  return app;
}
