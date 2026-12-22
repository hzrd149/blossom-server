/**
 * E2E tests for PUT /upload (BUD-02) and HEAD /upload (BUD-06 preflight).
 *
 * Runs against a real Hono app with a real LibSQL DB, real local storage in a
 * temp dir, and a real upload worker pool (1 worker).
 *
 * All tests share one server instance to avoid pool singleton conflicts.
 * sanitizeOps/sanitizeResources are disabled because the worker pool uses
 * MessagePorts that outlive individual tests (by design — they're reused).
 */

import { assertEquals, assertMatch } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { crypto as stdCrypto } from "@std/crypto";
import { join } from "@std/path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "nostr-tools";
import type { Client } from "@libsql/client";
import { countOwners, deleteBlob, getBlob, getBlobsForPrune, insertBlobRecord, insertMediaThumbnail, isOwner } from "../../src/db/blobs.ts";
import { initDb } from "../../src/db/client.ts";
import { createServerRuntime, stopServerRuntime } from "../../src/runtime.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import type { WriteSession } from "../../src/storage/interface.ts";
import { initPool } from "../../src/workers/pool.ts";
import { buildApp } from "../../src/server.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import type { Hono } from "@hono/hono";
import type { BlossomVariables } from "../../src/middleware/auth.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sk = generateSecretKey();
const pk = getPublicKey(sk);
/** A second key, for co-ownership and dedup tests. */
const sk2 = generateSecretKey();
const pk2 = getPublicKey(sk2);

/** Compute SHA-256 of bytes and return lowercase hex. */
async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = await stdCrypto.subtle.digest(
    "SHA-256",
    data.buffer as ArrayBuffer,
  );
  return encodeHex(new Uint8Array(buf));
}

/** Build a BUD-11 kind 24242 upload auth event. */
function makeUploadAuth(
  opts: {
    hash?: string; // x tag value — omit for open token
    expiration?: number;
    tTag?: string;
  } = {},
  secretKey: Uint8Array = sk,
): NostrEvent {
  const now = Math.floor(Date.now() / 1000);
  const tags: string[][] = [
    ["t", opts.tTag ?? "upload"],
    ["expiration", String(opts.expiration ?? now + 600)],
  ];
  if (opts.hash) tags.push(["x", opts.hash]);
  return finalizeEvent(
    {
      kind: 24242,
      created_at: now,
      tags,
      content: "Upload blob",
    },
    secretKey,
  );
}

/** Encode event as Base64url for the Authorization header. */
function encodeAuth(event: NostrEvent): string {
  return `Nostr ${encodeBase64Url(new TextEncoder().encode(JSON.stringify(event)))}`;
}

function findNip94Tag(
  descriptor: { nip94?: string[][] },
  name: string,
): string[] | undefined {
  return descriptor.nip94?.find((tag) => tag[0] === name);
}

// ---------------------------------------------------------------------------
// Shared server setup
//
// We use two shared app instances:
//   - appNoAuth: upload.requireAuth = false (for testing upload mechanics)
//   - appWithAuth: upload.requireAuth = true (for testing auth enforcement)
//
// Both share the same pool singleton (initPool is called once).
// ---------------------------------------------------------------------------

let appNoAuth: Hono<{ Variables: BlossomVariables }>;
let appWithAuth: Hono<{ Variables: BlossomVariables }>;
let db: Client;
let storage: LocalStorage;
let tmpDir: string;
let storageDir: string;
let cleanup: () => Promise<void>;

// Deno doesn't have a native beforeAll, so we use a setup test that runs first.
// All subsequent tests use sanitizeOps: false, sanitizeResources: false to avoid
// false leak warnings from the persistent MessagePort in the worker pool.
Deno.test({
  name: "e2e setup: initialize shared server",
  async fn() {
    tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_upload_" });
    const dbPath = join(tmpDir, "test.db");
    storageDir = join(tmpDir, "blobs");
    const dbConfig = { path: dbPath };

    db = await initDb(dbConfig);
    storage = new LocalStorage(storageDir);
    await storage.setup();

    // Initialize the pool singleton once — shared across all tests in this file
    // Args: workers, maxJobsPerWorker, throughputWindowMs, db, dbConfig
    const pool = initPool(1, 4, 500, db, dbConfig);

    const configNoAuth = ConfigSchema.parse({
      publicDomain: "localhost",
      upload: { requireAuth: false, enabled: true },
    });
    const configWithAuth = ConfigSchema.parse({
      publicDomain: "localhost",
      upload: { requireAuth: true, enabled: true },
    });

    appNoAuth = await buildApp(db, storage, configNoAuth);
    appWithAuth = await buildApp(db, storage, configWithAuth);

    cleanup = async () => {
      pool.shutdown();
      db.close();
      await Deno.remove(tmpDir, { recursive: true });
    };
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

/** Convenience wrapper: send a request to the no-auth app. */
function fetchNoAuth(path: string, init?: RequestInit): Promise<Response> {
  return Promise.resolve(
    appNoAuth.fetch(new Request(`http://localhost${path}`, init)),
  );
}

function fetchNoAuthAtOrigin(
  origin: string,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return Promise.resolve(
    appNoAuth.fetch(new Request(`${origin}${path}`, init)),
  );
}

/** Convenience wrapper: send a request to the auth-required app. */
function fetchWithAuth(path: string, init?: RequestInit): Promise<Response> {
  return Promise.resolve(
    appWithAuth.fetch(new Request(`http://localhost${path}`, init)),
  );
}

function assertBlobUrl(
  actualUrl: string,
  expected: {
    protocol: string;
    host: string;
    hash: string;
    ext?: string;
  },
): void {
  const url = new URL(actualUrl);
  assertEquals(url.protocol, expected.protocol);
  assertEquals(url.host, expected.host);
  assertEquals(
    url.pathname,
    `/${expected.hash}${expected.ext ? `.${expected.ext}` : ""}`,
  );
}

// Test options used for every test — suppress leak detection for the worker pool
const testOpts = { sanitizeOps: false, sanitizeResources: false } as const;

/** A request body that enqueues `bytes` up front and records whether it was cancelled or pulled. */
function trackedBody(bytes: Uint8Array): { body: ReadableStream<Uint8Array>; counts: { cancel: number; pull: number } } {
  const counts = { cancel: 0, pull: 0 };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    pull() {
      counts.pull++;
      throw new Error("rejected upload body must not be pulled");
    },
    cancel() {
      counts.cancel++;
    },
  });
  return { body, counts };
}

/** Authenticated PUT /upload declaring `hash`, signed by `secretKey` and scoped to it unless `auth` is given. */
function dedupPut(
  hash: string,
  opts: { body?: BodyInit | null; contentLength?: number; contentType?: string; secretKey?: Uint8Array; auth?: NostrEvent } = {},
): Promise<Response> {
  return fetchWithAuth("/upload", {
    method: "PUT",
    headers: {
      ...(opts.contentLength === undefined ? {} : { "Content-Length": String(opts.contentLength) }),
      "Content-Type": opts.contentType ?? "application/octet-stream",
      "X-SHA-256": hash,
      Authorization: encodeAuth(opts.auth ?? makeUploadAuth({ hash }, opts.secretKey ?? sk)),
    },
    body: opts.body ?? undefined,
  });
}

/** Names in the shared staging directory (`.tmp`), sorted. */
async function stagingEntries(): Promise<string[]> {
  return (await Array.fromAsync(Deno.readDir(join(storageDir, ".tmp")))).map((entry) => entry.name).sort();
}

/** Stored file names for `hash` in the shared storage directory, sorted. */
async function storedFiles(hash: string): Promise<string[]> {
  return (await Array.fromAsync(Deno.readDir(storageDir))).map((entry) => entry.name).filter((name) => name.startsWith(hash)).sort();
}

// ---------------------------------------------------------------------------
// PUT /upload — basic validation
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /upload: missing Content-Length returns 411",
  async fn() {
    const res = await fetchNoAuth("/upload", {
      method: "PUT",
      body: new Uint8Array([1, 2, 3]),
    });
    assertEquals(res.status, 411);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: Content-Length exceeds maxSize returns 413",
  async fn() {
    // Build a one-off app with a tiny maxSize (100 bytes) so a 1 KB body triggers 413.
    const smallDb = await initDb({ path: join(tmpDir, "small-maxsize.db") });
    const smallStorage = new LocalStorage(join(tmpDir, "blobs-small-maxsize"));
    await smallStorage.setup();
    const smallConfig = ConfigSchema.parse({
      publicDomain: "localhost",
      storage: { rules: [] },
      upload: { requireAuth: false, enabled: true, maxSize: 100 },
    });
    const smallApp = await buildApp(smallDb, smallStorage, smallConfig);

    const res = await smallApp.fetch(
      new Request("http://localhost/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(1024), // 1 KB > 100 bytes
          "Content-Type": "application/octet-stream",
        },
        body: new Uint8Array(0),
      }),
    );
    assertEquals(res.status, 413);
    await res.body?.cancel();
    smallDb.close();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: streamed bytes exceeding maxSize return 413 and release the worker",
  async fn() {
    const smallDb = await initDb({ path: join(tmpDir, "stream-maxsize.db") });
    const smallStorage = new LocalStorage(join(tmpDir, "blobs-stream-maxsize"));
    await smallStorage.setup();
    const smallConfig = ConfigSchema.parse({
      publicDomain: "localhost",
      storage: { rules: [{ type: "*", expiration: "1 month" }] },
      upload: { requireAuth: false, enabled: true, maxSize: 100 },
    });
    const smallApp = await buildApp(smallDb, smallStorage, smallConfig);

    try {
      const oversized = await smallApp.fetch(
        new Request("http://localhost/upload", {
          method: "PUT",
          headers: {
            "Content-Length": "100",
            "Content-Type": "application/octet-stream",
          },
          body: new Uint8Array(101),
        }),
      );
      assertEquals(oversized.status, 413);
      await oversized.body?.cancel();

      const atLimit = await smallApp.fetch(
        new Request("http://localhost/upload", {
          method: "PUT",
          headers: {
            "Content-Length": "100",
            "Content-Type": "application/octet-stream",
          },
          body: new Uint8Array(100),
        }),
      );
      assertEquals(atLimit.status, 201);
      await atLimit.body?.cancel();

      const tempFiles = [];
      for await (const entry of Deno.readDir(smallStorage.tmpDir)) {
        tempFiles.push(entry.name);
      }
      assertEquals(tempFiles, []);
    } finally {
      smallDb.close();
    }
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: disallowed MIME type returns 415",
  async fn() {
    // Build a one-off app that only accepts images via storage rules
    const restrictedStorageDir = join(tmpDir, "blobs-restricted");
    const restrictedDb = await initDb({ path: join(tmpDir, "restricted.db") });
    const restrictedStorage = new LocalStorage(restrictedStorageDir);
    await restrictedStorage.setup();
    const restrictedConfig = ConfigSchema.parse({
      publicDomain: "localhost",
      storage: { rules: [{ type: "image/*", expiration: "1 month" }] },
      upload: { requireAuth: false, enabled: true },
    });
    // Note: getPool() singleton is reused here — same pool, different config
    const restrictedApp = await buildApp(
      restrictedDb,
      restrictedStorage,
      restrictedConfig,
    );

    const body = new Uint8Array([1, 2, 3]);
    const res = await restrictedApp.fetch(
      new Request("http://localhost/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "application/octet-stream", // not image/* → 415
        },
        body,
      }),
    );
    assertEquals(res.status, 415);
    await res.body?.cancel();
    restrictedDb.close();
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /upload — auth enforcement
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /upload: no auth when required returns 401",
  async fn() {
    const body = new Uint8Array([1, 2, 3]);
    const res = await fetchWithAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
      },
      body,
    });
    assertEquals(res.status, 401);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: multipart is cancelled before malformed auth parsing",
  async fn() {
    let cancelCount = 0;
    let pullCount = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      pull() {
        pullCount++;
        throw new Error("rejected multipart body must not be pulled");
      },
      cancel() {
        cancelCount++;
      },
    });

    const res = await fetchWithAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": "3",
        "Content-Type": 'Multipart/Form-Data; boundary="blossom-boundary"',
        Authorization: "Nostr not-valid-base64url%",
      },
      body,
    });

    assertEquals(res.status, 415);
    assertEquals(cancelCount, 1);
    assertEquals(pullCount, 0);
    assertMatch(res.headers.get("X-Reason") ?? "", /^[\x20-\x7e]+$/);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: urlencoded body with parameters is cancelled without pulling",
  async fn() {
    let cancelCount = 0;
    let pullCount = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      pull() {
        pullCount++;
        throw new Error("rejected urlencoded body must not be pulled");
      },
      cancel() {
        cancelCount++;
      },
    });

    const res = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": "3",
        "Content-Type": "Application/X-Www-Form-Urlencoded; charset=UTF-8",
      },
      body,
    });

    assertEquals(res.status, 415);
    assertEquals(cancelCount, 1);
    assertEquals(pullCount, 0);
    assertMatch(res.headers.get("X-Reason") ?? "", /^[\x20-\x7e]+$/);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: raw body still reaches malformed auth parsing",
  async fn() {
    const body = new Uint8Array([1, 2, 3]);
    const res = await fetchWithAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        Authorization: "Nostr not-valid-base64url%",
      },
      body,
    });

    assertEquals(res.status, 400);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: auth with wrong t tag returns 403",
  async fn() {
    const body = new Uint8Array([1, 2, 3]);
    const auth = makeUploadAuth({ tTag: "delete" });
    const res = await fetchWithAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        Authorization: encodeAuth(auth),
      },
      body,
    });
    assertEquals(res.status, 403);
    await res.body?.cancel();
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /upload — successful upload
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /upload: successful new upload returns 201 BlobDescriptor",
  async fn() {
    const body = new TextEncoder().encode("hello blossom");
    const expectedHash = await sha256Hex(body);

    const res = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "text/plain",
      },
      body,
    });
    assertEquals(res.status, 201);

    const json = await res.json();
    assertEquals(json.sha256, expectedHash);
    assertEquals(json.size, body.byteLength);
    assertEquals(json.type, "text/plain");
    assertEquals(json.dim, undefined);
    assertBlobUrl(json.url, {
      protocol: "http:",
      host: "localhost",
      hash: expectedHash,
      ext: "txt",
    });
    assertEquals(findNip94Tag(json, "url"), ["url", json.url]);
    assertEquals(findNip94Tag(json, "m"), ["m", "text/plain"]);
    assertEquals(findNip94Tag(json, "x"), ["x", expectedHash]);
    assertEquals(findNip94Tag(json, "size"), ["size", String(body.byteLength)]);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: https request returns descriptor URL with https scheme",
  async fn() {
    const body = new TextEncoder().encode("hello over https");
    const expectedHash = await sha256Hex(body);

    const res = await fetchNoAuthAtOrigin("https://localhost", "/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "text/plain",
      },
      body,
    });
    assertEquals(res.status, 201);

    const json = await res.json();
    assertBlobUrl(json.url, {
      protocol: "https:",
      host: "localhost",
      hash: expectedHash,
      ext: "txt",
    });
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: declared hash with missing x scope returns 403 and cancels before pull",
  async fn() {
    const bytes = new TextEncoder().encode("authenticated upload denied early");
    const hash = await sha256Hex(bytes);
    const auth = makeUploadAuth({});
    let cancelCount = 0;
    let pullCount = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
      },
      pull() {
        pullCount++;
        throw new Error("scope-denied upload body must not be pulled");
      },
      cancel() {
        cancelCount++;
      },
    });

    const res = await fetchWithAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(bytes.byteLength),
        "Content-Type": "text/plain",
        "X-SHA-256": hash,
        Authorization: encodeAuth(auth),
      },
      body,
    });
    assertEquals(res.status, 403);
    assertEquals(cancelCount, 1);
    assertEquals(pullCount, 0);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: missing deferred x scope aborts staged bytes and metadata",
  async fn() {
    const body = new TextEncoder().encode("authenticated upload denied after hashing");
    const hash = await sha256Hex(body);
    const auth = makeUploadAuth({});
    const stagingDir = join(storageDir, ".tmp");
    const entriesBefore = (await Array.fromAsync(Deno.readDir(stagingDir))).map((entry) => entry.name).sort();

    const res = await fetchWithAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "text/plain",
        Authorization: encodeAuth(auth),
      },
      body,
    });
    assertEquals(res.status, 403);
    await res.body?.cancel();

    const entriesAfter = (await Array.fromAsync(Deno.readDir(stagingDir))).map((entry) => entry.name).sort();
    assertEquals(entriesAfter, entriesBefore);

    const blob = await fetchWithAuth(`/${hash}`);
    assertEquals(blob.status, 404);
    await blob.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: deferred x scope cleanup failure returns 500",
  async fn() {
    class FailingAbortStorage extends LocalStorage {
      override async abortWrite(session: WriteSession): Promise<void> {
        await super.abortWrite(session);
        throw new Error("simulated staged upload cleanup failure");
      }
    }

    const failingDb = await initDb({ path: join(tmpDir, "cleanup-failure.db") });
    const failingStorage = new FailingAbortStorage(join(tmpDir, "blobs-cleanup-failure"));
    await failingStorage.setup();
    const failingConfig = ConfigSchema.parse({
      publicDomain: "localhost",
      upload: { requireAuth: true, enabled: true },
    });
    const failingApp = await buildApp(failingDb, failingStorage, failingConfig);
    const body = new TextEncoder().encode("cleanup failure upload");

    try {
      const res = await failingApp.fetch(
        new Request("http://localhost/upload", {
          method: "PUT",
          headers: {
            "Content-Length": String(body.byteLength),
            "Content-Type": "text/plain",
            Authorization: encodeAuth(makeUploadAuth({})),
          },
          body,
        }),
      );
      assertEquals(res.status, 500);
      await res.body?.cancel();
    } finally {
      failingDb.close();
    }
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: matching scope with expiration beyond 30 days returns 201",
  async fn() {
    const body = new TextEncoder().encode("long future authorization");
    const hash = await sha256Hex(body);
    const expiration = Math.floor(Date.now() / 1000) + 31 * 24 * 60 * 60;
    const auth = makeUploadAuth({ hash, expiration });

    const res = await fetchWithAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "text/plain",
        "X-SHA-256": hash,
        Authorization: encodeAuth(auth),
      },
      body,
    });
    assertEquals(res.status, 201);
    const descriptor = await res.json();
    assertEquals(descriptor.sha256, hash);
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /upload — X-SHA-256 hash verification
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /upload: matching X-SHA-256 returns 201",
  async fn() {
    const body = new TextEncoder().encode("verifiable content");
    const hash = await sha256Hex(body);

    const res = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        "X-SHA-256": hash,
      },
      body,
    });
    assertEquals(res.status, 201);

    const json = await res.json();
    assertEquals(json.sha256, hash);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: mismatched X-SHA-256 returns 409 Conflict",
  async fn() {
    const body = new TextEncoder().encode("real content");
    const wrongHash = "a".repeat(64);

    const res = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        "X-SHA-256": wrongHash,
      },
      body,
    });
    assertEquals(res.status, 409);

    // X-Reason header should contain mismatch info
    const reason = res.headers.get("X-Reason") ?? "";
    assertMatch(reason, /[Hh]ash mismatch|[Mm]ismatch/);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: mismatched X-SHA-256 returns 409 with X-Reason containing mismatch info",
  async fn() {
    const body = new TextEncoder().encode("conflict test content");
    const wrongHash = "c".repeat(64);

    const res = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        "X-SHA-256": wrongHash,
      },
      body,
    });
    assertEquals(res.status, 409);
    const reason = res.headers.get("X-Reason") ?? "";
    assertMatch(reason, /[Hh]ash mismatch/);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: invalid X-SHA-256 format returns 400",
  async fn() {
    const body = new TextEncoder().encode("content");
    const res = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        "X-SHA-256": "not-a-valid-hash",
      },
      body,
    });
    assertEquals(res.status, 400);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: without X-SHA-256 computed hash is correct",
  async fn() {
    const body = new TextEncoder().encode("no declared hash");
    const expectedHash = await sha256Hex(body);

    const res = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
      },
      body,
    });
    assertEquals(res.status, 201);

    const json = await res.json();
    // Even without X-SHA-256 the server MUST compute and return the correct hash
    assertEquals(
      json.sha256,
      expectedHash,
      "Computed hash must match actual content hash",
    );
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /upload — x-tag enforcement (BUD-11)
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /upload: x-tagged auth with matching X-SHA-256 → 201",
  async fn() {
    const body = new TextEncoder().encode("x tag scoped upload");
    const hash = await sha256Hex(body);
    const auth = makeUploadAuth({ hash });

    const res = await fetchWithAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        "X-SHA-256": hash,
        Authorization: encodeAuth(auth),
      },
      body,
    });
    assertEquals(res.status, 201);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: x-tagged auth with non-matching X-SHA-256 → 403",
  async fn() {
    const body = new TextEncoder().encode("different content");
    const actualHash = await sha256Hex(body);
    const wrongHash = "b".repeat(64);

    // Token scoped to wrongHash, but we're declaring actualHash
    const auth = makeUploadAuth({ hash: wrongHash });

    const res = await fetchWithAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        "X-SHA-256": actualHash,
        Authorization: encodeAuth(auth),
      },
      body,
    });
    assertEquals(res.status, 403);
    await res.body?.cancel();
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /upload — deduplication
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /upload: same content uploaded twice returns same descriptor (dedup)",
  async fn() {
    const body = new TextEncoder().encode("deduplicated content abc123");
    const hash = await sha256Hex(body);

    const doUpload = async () => {
      const res = await fetchNoAuth("/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "application/octet-stream",
          "X-SHA-256": hash,
        },
        body: body.slice(),
      });
      return res;
    };

    const res1 = await doUpload();
    assertEquals(res1.status, 201);
    const json1 = await res1.json();

    const res2 = await doUpload();
    assertEquals(res2.status, 200);
    const json2 = await res2.json();

    assertEquals(json1.sha256, json2.sha256);
    assertEquals(json1.url, json2.url);
    assertEquals(json1.size, json2.size);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: dedup hit drains the request body rather than cancelling",
  async fn() {
    const body = new TextEncoder().encode("drain-on-dedup payload");
    const hash = await sha256Hex(body);

    // Seed the blob so the next upload takes the dedup path.
    const seed = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        "X-SHA-256": hash,
      },
      body: body.slice(),
    });
    assertEquals(seed.status, 201);

    // Re-upload with a streaming body that records whether it was cancelled.
    // Cancelling a body the client is still sending resets the request stream,
    // which Firefox reports as NS_ERROR_NET_PARTIAL_TRANSFER even though this
    // path returns 200 — so the dedup response must consume the stream.
    let cancelled = false;
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= body.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(body.slice(offset, offset + 8));
        offset += 8;
      },
      cancel() {
        cancelled = true;
      },
    });

    const res = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        "X-SHA-256": hash,
      },
      body: stream,
    });

    assertEquals(res.status, 200);
    await res.json();
    assertEquals(cancelled, false);
    assertEquals(offset >= body.byteLength, true);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: dedup hit with a Content-Length that differs from the stored size returns 409 and cancels the body unread",
  async fn() {
    const bytes = new TextEncoder().encode("dedup seed");
    const hash = await sha256Hex(bytes);
    const seed = await dedupPut(hash, { body: bytes, contentLength: bytes.byteLength });
    assertEquals(seed.status, 201);
    await seed.body?.cancel();

    // A body of another length cannot have the stored hash: refused before any byte is read.
    const tracked = trackedBody(bytes);
    const res = await dedupPut(hash, { body: tracked.body, contentLength: 32, secretKey: sk2 });
    assertEquals(res.status, 409);
    assertMatch(res.headers.get("X-Reason") ?? "", /Hash mismatch/);
    assertEquals(tracked.counts, { cancel: 1, pull: 0 });
    assertEquals(await isOwner(db, hash, pk2), false);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: dedup hit with mismatched bytes returns 409 and grants no ownership",
  async fn() {
    const bytes = new TextEncoder().encode("dedup mismatch");
    const hash = await sha256Hex(bytes);
    const seed = await dedupPut(hash, { body: bytes, contentLength: bytes.byteLength });
    assertEquals(seed.status, 201);
    await seed.body?.cancel();

    // Same length, other bytes: only the hash the worker computes can tell.
    const other = new TextEncoder().encode("dedup_mismatch");
    const res = await dedupPut(hash, { body: other, contentLength: other.byteLength, secretKey: sk2 });
    assertEquals(res.status, 409);
    assertMatch(res.headers.get("X-Reason") ?? "", /Hash mismatch/);
    assertEquals(await isOwner(db, hash, pk2), false);
    assertEquals(await stagingEntries(), []);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: dedup hit with a stream longer than the stored size returns 409",
  async fn() {
    const bytes = new TextEncoder().encode("0123456789");
    const hash = await sha256Hex(bytes);
    const seed = await dedupPut(hash, { body: bytes, contentLength: bytes.byteLength });
    assertEquals(seed.status, 201);
    await seed.body?.cancel();

    // The declared length matches the stored size; the stream delivers five bytes more.
    const streamBytes = new Uint8Array(bytes.byteLength + 5).fill(0x41);
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= streamBytes.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(streamBytes.slice(offset, offset + 5));
        offset += 5;
      },
    });
    const res = await dedupPut(hash, { body: stream, contentLength: bytes.byteLength, secretKey: sk2 });
    assertEquals(res.status, 409);
    assertMatch(res.headers.get("X-Reason") ?? "", /Hash mismatch/);
    assertEquals(await isOwner(db, hash, pk2), false);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: dedup hit with matching bytes grants ownership and returns the stored descriptor",
  async fn() {
    const bytes = new TextEncoder().encode("dedup co-owned bytes");
    const hash = await sha256Hex(bytes);
    const seed = await dedupPut(hash, { body: bytes, contentLength: bytes.byteLength });
    assertEquals(seed.status, 201);
    const first = await seed.json();

    const res = await dedupPut(hash, { body: bytes.slice(), contentLength: bytes.byteLength, secretKey: sk2 });
    assertEquals(res.status, 200);
    const second = await res.json();
    assertEquals(second.sha256, first.sha256);
    assertEquals(second.uploaded, first.uploaded);
    assertEquals(second.url, first.url);
    assertEquals(await isOwner(db, hash, pk2), true);
    assertEquals(await countOwners(db, hash), 2);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: dedup hit with a missing or mismatched x tag returns 403 before the body is read",
  async fn() {
    const bytes = new TextEncoder().encode("dedup scope check");
    const hash = await sha256Hex(bytes);
    const seed = await dedupPut(hash, { body: bytes, contentLength: bytes.byteLength });
    assertEquals(seed.status, 201);
    await seed.body?.cancel();

    for (const auth of [makeUploadAuth({}, sk2), makeUploadAuth({ hash: "b".repeat(64) }, sk2)]) {
      const tracked = trackedBody(bytes);
      const res = await dedupPut(hash, { body: tracked.body, contentLength: bytes.byteLength, auth });
      assertEquals(res.status, 403);
      assertEquals(tracked.counts, { cancel: 1, pull: 0 });
      await res.body?.cancel();
    }
    assertEquals(await isOwner(db, hash, pk2), false);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: a zero-byte blob can be re-uploaded and co-owned",
  async fn() {
    const hash = await sha256Hex(new Uint8Array(0));
    const seed = await dedupPut(hash, { body: new Uint8Array(0), contentLength: 0 });
    assertEquals(seed.status, 201);
    await seed.body?.cancel();

    // An empty body is the whole blob; so is no body at all with Content-Length 0.
    for (const body of [new Uint8Array(0), null]) {
      const res = await dedupPut(hash, { body, contentLength: 0, secretKey: sk2 });
      assertEquals(res.status, 200);
      const descriptor = await res.json();
      assertEquals(descriptor.sha256, hash);
      assertEquals(descriptor.size, 0);
      assertEquals(await isOwner(db, hash, pk2), true);
    }
    assertEquals(await countOwners(db, hash), 2);
    assertEquals(await stagingEntries(), []);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: a non-owner's verified re-upload does not make a live blob prunable",
  async fn() {
    const pruneDb = await initDb({ path: join(tmpDir, "dedup-prune.db") });
    const pruneStorage = new LocalStorage(join(tmpDir, "blobs-dedup-prune"));
    await pruneStorage.setup();
    const pruneConfig = ConfigSchema.parse({
      publicDomain: "localhost",
      storage: { rules: [{ type: "*", expiration: "1 week", basis: "accessed" }] },
      upload: { requireAuth: true, enabled: true },
    });
    const runtime = await createServerRuntime(pruneDb, pruneStorage, pruneConfig);
    const pruneApp = await buildApp(pruneDb, pruneStorage, pruneConfig, { runtime });
    const bytes = new TextEncoder().encode("a dedup must not make this blob prunable");
    const hash = await sha256Hex(bytes);
    const put = (secretKey: Uint8Array) =>
      pruneApp.fetch(
        new Request("http://localhost/upload", {
          method: "PUT",
          headers: {
            "Content-Length": String(bytes.byteLength),
            "Content-Type": "text/plain",
            "X-SHA-256": hash,
            Authorization: encodeAuth(makeUploadAuth({ hash }, secretKey)),
          },
          body: bytes.slice(),
        }),
      );

    try {
      const first = await put(sk);
      assertEquals(first.status, 201);
      await first.body?.cancel();

      // Uploaded and last accessed 30 days ago, so the one-week rule would take the blob.
      const old = Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60;
      await pruneDb.execute({ sql: "UPDATE blobs SET uploaded = ? WHERE sha256 = ?", args: [old, hash] });
      await pruneDb.execute({ sql: "UPDATE accessed SET timestamp = ? WHERE blob = ?", args: [old, hash] });

      const second = await put(sk2);
      assertEquals(second.status, 200);
      await second.body?.cancel();
      assertEquals(await isOwner(pruneDb, hash, pk2), true);

      const now = Math.floor(Date.now() / 1000);
      assertEquals(await getBlobsForPrune(pruneDb, now - 7 * 24 * 60 * 60, 1000, "accessed"), []);
      assertEquals((await runtime.prune.trigger())!.deleted, 0);
      assertEquals((await getBlob(pruneDb, hash))!.sha256, hash);
      assertEquals(await pruneStorage.has(hash, "txt"), true);
    } finally {
      await stopServerRuntime(runtime);
      pruneDb.close();
    }
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: a dedup candidate removed during the transfer is stored as a new upload",
  async fn() {
    const bytes = new TextEncoder().encode("vanishing dedup candidate");
    const hash = await sha256Hex(bytes);
    const seed = await dedupPut(hash, { body: bytes, contentLength: bytes.byteLength });
    assertEquals(seed.status, 201);
    await seed.body?.cancel();

    // The row and its file disappear from under the transfer once the first chunk is on its way.
    const half = Math.floor(bytes.byteLength / 2);
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        pulls++;
        if (pulls === 1) {
          controller.enqueue(bytes.slice(0, half));
          return;
        }
        assertEquals(await deleteBlob(db, hash), true);
        assertEquals(await storage.remove(hash, ""), true);
        controller.enqueue(bytes.slice(half));
        controller.close();
      },
    });

    const res = await dedupPut(hash, { body: stream, contentLength: bytes.byteLength, secretKey: sk2 });
    assertEquals(res.status, 201);
    const descriptor = await res.json();
    assertEquals(descriptor.sha256, hash);
    assertEquals(pulls, 2);

    // Nothing of the removed record survives: the caller is the sole owner and the file is back.
    assertEquals(await countOwners(db, hash), 1);
    assertEquals(await isOwner(db, hash, pk2), true);
    assertEquals(await isOwner(db, hash, pk), false);
    assertEquals(await storedFiles(hash), [hash]);
    assertEquals(await stagingEntries(), []);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: re-uploading a linked thumbnail's exact bytes does not grant ownership",
  async fn() {
    const bytes = new TextEncoder().encode("linked thumbnail bytes");
    const hash = await sha256Hex(bytes);
    const parent = await sha256Hex(new TextEncoder().encode("linked thumbnail parent"));

    // A generated thumbnail is stored without owners and linked to its parent.
    const session = await storage.beginWrite(bytes.byteLength);
    const writer = session.writable.getWriter();
    await writer.write(bytes);
    await writer.close();
    await storage.commitWrite(session, hash, "webp");
    await insertBlobRecord(db, { sha256: parent, size: 1, type: "image/png", uploaded: 1_700_000_000, nip94: null });
    await insertBlobRecord(db, { sha256: hash, size: bytes.byteLength, type: "image/webp", uploaded: 1_700_000_000, nip94: null });
    await insertMediaThumbnail(db, parent, hash);

    // Thumbnail bytes are public, so possessing them says nothing about having uploaded the blob.
    const res = await dedupPut(hash, { body: bytes, contentLength: bytes.byteLength });
    assertEquals(res.status, 200);
    await res.body?.cancel();
    assertEquals(await countOwners(db, hash), 0);
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /upload — stored duplicates: one stored file per hash
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /upload: re-upload with another Content-Type and no X-SHA-256 returns 200 with the stored descriptor and writes no second file",
  async fn() {
    const bytes = new TextEncoder().encode("stored once per hash");
    const hash = await sha256Hex(bytes);
    const put = (contentType: string) =>
      fetchWithAuth("/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(bytes.byteLength),
          "Content-Type": contentType,
          Authorization: encodeAuth(makeUploadAuth({ hash })),
        },
        body: bytes.slice(),
      });

    const first = await put("text/plain");
    assertEquals(first.status, 201);
    const firstDescriptor = await first.json();
    const stagingBefore = await stagingEntries();

    const before = Math.floor(Date.now() / 1000);
    const second = await put("application/json");
    assertEquals(second.status, 200);
    const secondDescriptor = await second.json();

    // The stored type and URL win; nothing of the second request is echoed back.
    assertEquals(secondDescriptor, firstDescriptor);
    assertBlobUrl(secondDescriptor.url, { protocol: "http:", host: "localhost", hash, ext: "txt" });
    assertEquals(secondDescriptor.type, "text/plain");
    assertEquals(secondDescriptor.size, bytes.byteLength);
    assertEquals(await storedFiles(hash), [`${hash}.txt`]);
    assertEquals(await stagingEntries(), stagingBefore);

    // A repeat upload that sends the bytes counts as an access.
    const accessed = await db.execute({ sql: "SELECT timestamp FROM accessed WHERE blob = ?", args: [hash] });
    assertEquals(Number(accessed.rows[0][0]) >= before, true);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: a verified re-upload grants ownership",
  async fn() {
    const bytes = new TextEncoder().encode("verified re-upload ownership");
    const hash = await sha256Hex(bytes);
    const put = (secretKey: Uint8Array) =>
      fetchWithAuth("/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(bytes.byteLength),
          "Content-Type": "application/octet-stream",
          Authorization: encodeAuth(makeUploadAuth({ hash }, secretKey)),
        },
        body: bytes.slice(),
      });

    const first = await put(sk);
    assertEquals(first.status, 201);
    await first.body?.cancel();
    assertEquals(await isOwner(db, hash, pk2), false);

    const second = await put(sk2);
    assertEquals(second.status, 200);
    await second.body?.cancel();
    assertEquals(await isOwner(db, hash, pk2), true);
    assertEquals(await countOwners(db, hash), 2);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: concurrent first uploads of the same bytes leave one file",
  async fn() {
    const bytes = new TextEncoder().encode("concurrent first uploads");
    const hash = await sha256Hex(bytes);
    const put = (contentType: string) =>
      fetchNoAuth("/upload", {
        method: "PUT",
        headers: { "Content-Length": String(bytes.byteLength), "Content-Type": contentType },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.slice());
            controller.close();
          },
        }),
      });

    const responses = await Promise.all([put("text/plain"), put("image/png")]);
    assertEquals(responses.map((res) => res.status).sort(), [200, 201]);
    const descriptors = await Promise.all(responses.map((res) => res.json()));
    assertEquals(descriptors[0].sha256, hash);
    assertEquals(descriptors[0].url, descriptors[1].url);
    assertEquals(descriptors[0].type, descriptors[1].type);
    assertEquals((await storedFiles(hash)).length, 1);
    assertEquals(await stagingEntries(), []);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /upload: duplicate cleanup failure returns 500",
  async fn() {
    class FailingAbortStorage extends LocalStorage {
      override async abortWrite(session: WriteSession): Promise<void> {
        await super.abortWrite(session);
        throw new Error("simulated staged duplicate cleanup failure");
      }
    }

    const failingDb = await initDb({ path: join(tmpDir, "duplicate-cleanup-failure.db") });
    const failingStorage = new FailingAbortStorage(join(tmpDir, "blobs-duplicate-cleanup-failure"));
    await failingStorage.setup();
    const failingConfig = ConfigSchema.parse({
      publicDomain: "localhost",
      upload: { requireAuth: true, enabled: true },
    });
    const failingApp = await buildApp(failingDb, failingStorage, failingConfig);
    const bytes = new TextEncoder().encode("duplicate cleanup failure");
    const hash = await sha256Hex(bytes);
    const put = (contentType: string) =>
      failingApp.fetch(
        new Request("http://localhost/upload", {
          method: "PUT",
          headers: {
            "Content-Length": String(bytes.byteLength),
            "Content-Type": contentType,
            Authorization: encodeAuth(makeUploadAuth({ hash })),
          },
          body: bytes.slice(),
        }),
      );

    try {
      const first = await put("text/plain");
      assertEquals(first.status, 201);
      await first.body?.cancel();

      const second = await put("application/json");
      assertEquals(second.status, 500);
      await second.body?.cancel();

      const names = [];
      for await (const entry of Deno.readDir(failingStorage.dir)) {
        if (entry.name.startsWith(hash)) names.push(entry.name);
      }
      assertEquals(names, [`${hash}.txt`]);
    } finally {
      failingDb.close();
    }
  },
  ...testOpts,
});

Deno.test({
  name: "GET /list/:pubkey returns full valid blob URLs using request scheme",
  async fn() {
    const listDb = await initDb({ path: join(tmpDir, "list-url-test.db") });
    const listStorage = new LocalStorage(join(tmpDir, "blobs-list-url-test"));
    await listStorage.setup();
    const listConfig = ConfigSchema.parse({
      publicDomain: "cdn.example.com",
      upload: { requireAuth: true, enabled: true },
      list: { enabled: true, requireAuth: false, allowListOthers: true },
    });
    const listApp = await buildApp(listDb, listStorage, listConfig);

    const body = new TextEncoder().encode("list url coverage");
    const hash = await sha256Hex(body);
    const auth = makeUploadAuth({ hash });

    const uploadRes = await listApp.fetch(
      new Request("https://localhost/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "text/plain",
          Authorization: encodeAuth(auth),
        },
        body,
      }),
    );
    assertEquals(uploadRes.status, 201);

    const listRes = await listApp.fetch(
      new Request(`https://localhost/list/${pk}`),
    );
    assertEquals(listRes.status, 200);

    const descriptors = await listRes.json();
    assertEquals(descriptors.length, 1);
    assertEquals(descriptors[0].sha256, hash);
    assertBlobUrl(descriptors[0].url, {
      protocol: "https:",
      host: "cdn.example.com",
      hash,
      ext: "txt",
    });
    assertEquals(findNip94Tag(descriptors[0], "url"), [
      "url",
      descriptors[0].url,
    ]);
    assertEquals(findNip94Tag(descriptors[0], "m"), ["m", "text/plain"]);
    assertEquals(findNip94Tag(descriptors[0], "x"), ["x", hash]);
    assertEquals(findNip94Tag(descriptors[0], "size"), [
      "size",
      String(body.byteLength),
    ]);

    listDb.close();
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// HEAD /upload — BUD-06 preflight
// ---------------------------------------------------------------------------

Deno.test({
  name: "HEAD /upload: missing X-Content-Length returns 411",
  async fn() {
    const res = await fetchNoAuth("/upload", { method: "HEAD" });
    assertEquals(res.status, 411);
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /upload: malformed X-Content-Length returns 400",
  async fn() {
    for (const length of ["100junk", "1.5", "1e12", "-1", "+1", "9007199254740992"]) {
      const res = await fetchNoAuth("/upload", {
        method: "HEAD",
        headers: { "X-Content-Length": length },
      });
      assertEquals(res.status, 400, `length=${JSON.stringify(length)}`);
    }
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /upload: X-Content-Length exceeds maxSize returns 413",
  async fn() {
    // Build a one-off app with a tiny maxSize (100 bytes) so a 1 KB X-Content-Length triggers 413.
    const smallDb = await initDb({
      path: join(tmpDir, "small-maxsize-head.db"),
    });
    const smallStorage = new LocalStorage(
      join(tmpDir, "blobs-small-maxsize-head"),
    );
    await smallStorage.setup();
    const smallConfig = ConfigSchema.parse({
      publicDomain: "localhost",
      storage: { rules: [] },
      upload: { requireAuth: false, enabled: true, maxSize: 100 },
    });
    const smallApp = await buildApp(smallDb, smallStorage, smallConfig);

    const res = await smallApp.fetch(
      new Request("http://localhost/upload", {
        method: "HEAD",
        headers: { "X-Content-Length": String(1024) }, // 1 KB > 100 bytes
      }),
    );
    assertEquals(res.status, 413);
    smallDb.close();
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /upload: no auth when required returns 401",
  async fn() {
    const res = await fetchWithAuth("/upload", {
      method: "HEAD",
      headers: { "X-Content-Length": "100" },
    });
    assertEquals(res.status, 401);
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /upload: declared hash with missing x scope returns 403",
  async fn() {
    const hash = "a".repeat(64);
    const auth = makeUploadAuth({});
    const res = await fetchWithAuth("/upload", {
      method: "HEAD",
      headers: {
        "X-Content-Length": "100",
        "X-SHA-256": hash,
        Authorization: encodeAuth(auth),
      },
    });
    assertEquals(res.status, 403);
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /upload: declared hash with mismatched x scope returns 403",
  async fn() {
    const hash = "a".repeat(64);
    const auth = makeUploadAuth({ hash: "b".repeat(64) });
    const res = await fetchWithAuth("/upload", {
      method: "HEAD",
      headers: {
        "X-Content-Length": "100",
        "X-SHA-256": hash,
        Authorization: encodeAuth(auth),
      },
    });
    assertEquals(res.status, 403);
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /upload: declared hash with matching x scope returns 200",
  async fn() {
    const hash = "a".repeat(64);
    const auth = makeUploadAuth({ hash });
    const res = await fetchWithAuth("/upload", {
      method: "HEAD",
      headers: {
        "X-Content-Length": "100",
        "X-SHA-256": hash,
        Authorization: encodeAuth(auth),
      },
    });
    assertEquals(res.status, 200);
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /upload: authenticated headerless preflight remains compatible",
  async fn() {
    const auth = makeUploadAuth({});
    const res = await fetchWithAuth("/upload", {
      method: "HEAD",
      headers: {
        "X-Content-Length": "100",
        Authorization: encodeAuth(auth),
      },
    });
    assertEquals(res.status, 200);
  },
  ...testOpts,
});

for (
  const contentType of [
    'Multipart/Form-Data; boundary="blossom-boundary"',
    "Application/X-Www-Form-Urlencoded; charset=UTF-8",
  ]
) {
  Deno.test({
    name: `HEAD /upload: rejects envelope X-Content-Type ${contentType}`,
    async fn() {
      const res = await fetchWithAuth("/upload", {
        method: "HEAD",
        headers: {
          "X-Content-Length": "3",
          "X-Content-Type": contentType,
          Authorization: "Nostr not-valid-base64url%",
        },
      });

      assertEquals(res.status, 415);
      assertMatch(res.headers.get("X-Reason") ?? "", /^[\x20-\x7e]+$/);
    },
    ...testOpts,
  });
}

Deno.test({
  name: "HEAD /upload: ignores Content-Type when X-Content-Type is absent",
  async fn() {
    const res = await fetchNoAuth("/upload", {
      method: "HEAD",
      headers: {
        "X-Content-Length": "3",
        "Content-Type": "multipart/form-data",
      },
    });

    assertEquals(res.status, 200);
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /upload: valid preflight returns 200 OK",
  async fn() {
    const res = await fetchNoAuth("/upload", {
      method: "HEAD",
      headers: {
        "X-Content-Length": "100",
        "X-Content-Type": "application/octet-stream",
      },
    });
    assertEquals(res.status, 200);
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /upload: existing blob with X-SHA-256 returns 200 with dedup reason",
  async fn() {
    // Upload the blob first
    const body = new TextEncoder().encode("preflight dedup test xyz");
    const hash = await sha256Hex(body);

    const uploadRes = await fetchNoAuth("/upload", {
      method: "PUT",
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        "X-SHA-256": hash,
      },
      body,
    });
    assertEquals(uploadRes.status, 201);

    // Now preflight — should get 200 with X-Reason indicating dedup
    const res = await fetchNoAuth("/upload", {
      method: "HEAD",
      headers: {
        "X-Content-Length": String(body.byteLength),
        "X-Content-Type": "application/octet-stream",
        "X-SHA-256": hash,
      },
    });
    assertEquals(res.status, 200);
    const reason = res.headers.get("X-Reason") ?? "";
    assertMatch(reason, /[Dd]edup|already exists/);
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

Deno.test({
  name: "e2e teardown: shutdown shared server",
  async fn() {
    await cleanup();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});
