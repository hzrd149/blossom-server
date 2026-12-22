/**
 * E2E: bodies that stop sending must not hold an upload worker slot.
 *
 * PUT /mirror reads a body the server does not control (the origin), and
 * PUT /upload and PUT /media read one the client controls. Without a bound, a
 * body that sends nothing after its first bytes pins a slot of the shared
 * upload pool (and its staged temp file) for as long as the connection stays
 * open, so every other writer is refused with 503.
 *
 * Runs the real routes through a real Deno.serve listener, against a real
 * worker pool with a single slot (initPool(1, 1)) and a local Deno.serve
 * origin. The origin is reached through globalThis.fetch, retargeted for
 * https://1.1.1.1/… URLs exactly as tests/e2e/mirror-precheck.test.ts does;
 * client calls use the saved real fetch. The disconnect cases need a genuine
 * disconnect, which only a listening server can observe.
 *
 * sanitizeOps/sanitizeResources are off because the worker pool's
 * MessagePorts outlive individual tests. Every test starts its own app and
 * must leave the pool free (helpers pinned() and free()).
 */

import { assert, assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { crypto as stdCrypto } from "@std/crypto";
import { join } from "@std/path";
import type { NostrEvent } from "nostr-tools";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { createServerRuntime, stopServerRuntime } from "../../src/runtime.ts";
import type { ServerRuntime } from "../../src/runtime.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { initPool } from "../../src/workers/pool.ts";
import type { UploadWorkerPool } from "../../src/workers/pool.ts";

const testOpts = { sanitizeOps: false, sanitizeResources: false } as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sk = generateSecretKey();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long after the slowest expected outcome (~3s): a request that is never answered must fail, not hang the test. */
const WATCHDOG_MS = 15_000;

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await stdCrypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
  return encodeHex(new Uint8Array(digest));
}

/** Build a BUD-11 kind 24242 auth event. */
function authHeader(tTag: string, xTag?: string): string {
  const now = Math.floor(Date.now() / 1000);
  const tags: string[][] = [["t", tTag], ["expiration", String(now + 600)]];
  if (xTag) tags.push(["x", xTag]);
  const event: NostrEvent = finalizeEvent({ kind: 24242, created_at: now, tags, content: "body idle test" }, sk);
  return `Nostr ${encodeBase64Url(encoder.encode(JSON.stringify(event)))}`;
}

async function waitFor(pred: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(20);
  }
  return pred();
}

/** The head of an HTTP/1.1 PUT to the app, for a client that sends its body itself. */
function rawPutHead(path: string, headers: Record<string, string>, contentLength: number): string {
  const lines = [`PUT ${path} HTTP/1.1`, "Host: 127.0.0.1", ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
  return `${lines.join("\r\n")}\r\nContent-Length: ${contentLength}\r\n\r\n`;
}

/** Opens a connection to the app, sends `head` and then the first byte of the body, and holds it open. */
async function openStalledUpload(port: number, head: string): Promise<Deno.TcpConn> {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port });
  await conn.write(encoder.encode(head));
  await conn.write(new Uint8Array(1));
  return conn;
}

/** Reads until the response head is complete. Resolves to "" when the peer closes first or nothing arrives within WATCHDOG_MS. */
function readHead(conn: Deno.Conn): Promise<string> {
  const read = (async () => {
    const buf = new Uint8Array(4096);
    let head = "";
    for (;;) {
      const n = await conn.read(buf);
      if (n === null) return head;
      head += decoder.decode(buf.subarray(0, n));
      if (head.includes("\r\n\r\n")) return head;
    }
  })();
  return Promise.race([read, sleep(WATCHDOG_MS).then(() => "")]);
}

function closeQuietly(conn: Deno.Conn): void {
  try {
    conn.close();
  } catch {
    // already closed
  }
}

// ---------------------------------------------------------------------------
// Origin: a local listener that can drip, stall after its headers, or stall
// before them, and reports when the mirror side tears its responses down.
// ---------------------------------------------------------------------------

const ORIGIN_TYPE = { "content-type": "application/octet-stream" };
const DRIP_INTERVAL_MS = 2000;
const SLOW_CHUNKS = 16;
const SLOW_CHUNK_BYTES = 32;
const SLOW_GAP_MS = 150;
const slowBytes = new Uint8Array(SLOW_CHUNKS * SLOW_CHUNK_BYTES).map((_, i) => (i * 7) % 251);
const steadyDurationMs = SLOW_CHUNKS * SLOW_GAP_MS;

let originCancels = 0;
let originHeaderAborts = 0;
const stalledOriginBodies: ReadableStreamDefaultController<Uint8Array>[] = [];
const originTimers = new Set<ReturnType<typeof setInterval>>();

/** Sends one byte, then one byte every `intervalMs`, for ever; stops when cancelled. */
function drippingBody(intervalMs: number): ReadableStream<Uint8Array> {
  let timer!: ReturnType<typeof setInterval>;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(1));
      timer = setInterval(() => {
        try {
          controller.enqueue(new Uint8Array(1));
        } catch {
          clearInterval(timer);
        }
      }, intervalMs);
      originTimers.add(timer);
    },
    cancel() {
      originCancels++;
      clearInterval(timer);
      originTimers.delete(timer);
    },
  });
}

/** Sends its chunks steadily, one every SLOW_GAP_MS, and then closes. */
function steadyBody(): ReadableStream<Uint8Array> {
  let timer!: ReturnType<typeof setInterval>;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let sent = 0;
      timer = setInterval(() => {
        if (sent >= SLOW_CHUNKS) {
          controller.close();
          clearInterval(timer);
          originTimers.delete(timer);
          return;
        }
        controller.enqueue(slowBytes.slice(sent * SLOW_CHUNK_BYTES, (sent + 1) * SLOW_CHUNK_BYTES));
        sent++;
      }, SLOW_GAP_MS);
      originTimers.add(timer);
    },
    cancel() {
      originCancels++;
      clearInterval(timer);
      originTimers.delete(timer);
    },
  });
}

/**
 * Sends nothing. A test ends it through `stalledOriginBodies`; a cut by the
 * mirror side cancels it instead, which removes it from that list so a test
 * never closes a body that is already torn down.
 */
function stalledBody(): ReadableStream<Uint8Array> {
  let own: ReadableStreamDefaultController<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      own = controller;
      stalledOriginBodies.push(controller);
    },
    cancel() {
      originCancels++;
      const index = own ? stalledOriginBodies.indexOf(own) : -1;
      if (index >= 0) stalledOriginBodies.splice(index, 1);
    },
  });
}

const origin = Deno.serve({ port: 0, hostname: "127.0.0.1" }, (req) => {
  const path = new URL(req.url).pathname;
  if (path === "/drip") return new Response(drippingBody(DRIP_INTERVAL_MS), { headers: ORIGIN_TYPE });
  if (path === "/stallbody") {
    // Headers at once, then not a single body byte until the test closes it.
    return new Response(stalledBody(), { headers: ORIGIN_TYPE });
  }
  if (path === "/steady") return new Response(steadyBody(), { headers: ORIGIN_TYPE });
  if (path === "/stall-headers") {
    // Never answers: resolves only when the mirror side gives up on the request.
    return new Promise<Response>((resolve) => {
      const fallback = setTimeout(() => resolve(new Response("late")), 8000);
      req.signal.addEventListener("abort", () => {
        originHeaderAborts++;
        clearTimeout(fallback);
        resolve(new Response("gone"));
      });
    });
  }
  return new Response("unexpected path", { status: 404 });
});
const originPort = (origin.addr as Deno.NetAddr).port;

// The sanctioned injection point: the SSRF guard lets the public literal IP
// through, and the fetch lands on the local origin with its init untouched
// (redirect: "manual" and the abort signal included).
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.hostname === "1.1.1.1") {
    return realFetch(`http://127.0.0.1:${originPort}${url.pathname}${url.search}`, init);
  }
  return realFetch(input, init);
}) as typeof fetch;

// ---------------------------------------------------------------------------
// Shared state: one DB, one storage, one pool with a single slot.
// ---------------------------------------------------------------------------

const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_bodyidle_" });
const dbPath = join(tmpDir, "test.db");
const db = await initDb({ path: dbPath });
const storage = new LocalStorage(join(tmpDir, "blobs"));
await storage.setup();
const pool: UploadWorkerPool = initPool(1, 1, 500, db, { path: dbPath });

let server: Deno.HttpServer | undefined;
let runtime: ServerRuntime | undefined;

/** Starts the app on a fresh port with config overrides. The pool must be free, so an earlier test cannot hide behind this one. */
async function startApp(overrides: Record<string, unknown>): Promise<string> {
  await free();
  const config = ConfigSchema.parse(overrides);
  runtime = await createServerRuntime(db, storage, config);
  const app = await buildApp(db, storage, config, { runtime });
  server = Deno.serve({ port: 0, hostname: "127.0.0.1" }, app.fetch);
  return `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`;
}

async function stopApp(): Promise<void> {
  const running = server;
  server = undefined;
  if (running) await Promise.race([running.shutdown(), sleep(3000)]);
  const live = runtime;
  runtime = undefined;
  if (live) await stopServerRuntime(live);
}

async function tmpFiles(): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(storage.tmpDir)) names.push(entry.name);
  } catch {
    // missing directory: nothing staged
  }
  return names;
}

/** The single pool slot is taken and one body is staged. */
async function pinned(): Promise<boolean> {
  return pool.available === 0 && (await tmpFiles()).length === 1;
}

/**
 * Waits up to `ms` for the single pool slot to be free with nothing staged,
 * then asserts it.
 */
async function free(ms = 3000): Promise<void> {
  const idle = async () => pool.available === 1 && (await tmpFiles()).length === 0;
  assert(await waitFor(idle, ms), `pool.available=${pool.available}, staged=${JSON.stringify(await tmpFiles())}`);
}

/**
 * PUT /mirror for the given origin path. A watchdog aborts the request after
 * WATCHDOG_MS, so a mirror that is never answered fails with that reason
 * instead of hanging the test.
 */
function mirror(base: string, originPath: string, auth?: string, signal?: AbortSignal): Promise<Response> {
  const watchdog = new AbortController();
  const timer = setTimeout(() => watchdog.abort(new Error(`no response from PUT /mirror within ${WATCHDOG_MS}ms`)), WATCHDOG_MS);
  const combined = signal ? AbortSignal.any([signal, watchdog.signal]) : watchdog.signal;
  return realFetch(`${base}/mirror`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
    body: JSON.stringify({ url: `https://1.1.1.1${originPath}` }),
    signal: combined,
  }).finally(() => clearTimeout(timer));
}

/** PUT /upload with the x tag an auth-required server needs. */
function upload(base: string, bytes: Uint8Array<ArrayBuffer>): Promise<Response> {
  return sha256Hex(bytes).then((hash) =>
    realFetch(`${base}/upload`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", Authorization: authHeader("upload", hash) },
      body: bytes,
    })
  );
}

// ---------------------------------------------------------------------------
// PUT /mirror
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /mirror: an origin that drips slower than mirror.bodyIdleTimeout is cut with 502 and releases the slot",
  ...testOpts,
  async fn() {
    const base = await startApp({ mirror: { bodyIdleTimeout: 500 } });
    try {
      const cancelsBefore = originCancels;
      const started = Date.now();
      const res = await mirror(base, "/drip", authHeader("upload"));
      const elapsed = Date.now() - started;

      assertEquals(res.status, 502);
      assertEquals(res.headers.get("X-Reason"), "Origin server did not send data within 500ms");
      assertEquals(await res.text(), "Origin server did not send data within 500ms");
      assert(elapsed >= 450, `the cut waits for the idle window (elapsed ${elapsed}ms)`);
      assert(elapsed < 2500, `the cut comes from the idle bound, well before the next drip (elapsed ${elapsed}ms)`);

      await free();
      assert(await waitFor(() => originCancels === cancelsBefore + 1, 3000), "the origin's cancel() ran: its connection was torn down");

      const bytes = encoder.encode("uploads work again");
      const recovery = await upload(base, bytes);
      assertEquals(recovery.status, 201);
      assertEquals(((await recovery.json()) as { sha256: string }).sha256, await sha256Hex(bytes));
    } finally {
      await stopApp();
    }
  },
});

Deno.test({
  name: "PUT /mirror: headers with no body bytes are cut with 502",
  ...testOpts,
  async fn() {
    const base = await startApp({ mirror: { bodyIdleTimeout: 400 } });
    try {
      const cancelsBefore = originCancels;
      const started = Date.now();
      const res = await mirror(base, "/stallbody", authHeader("upload"));
      const elapsed = Date.now() - started;

      assertEquals(res.status, 502);
      assertEquals(res.headers.get("X-Reason"), "Origin server did not send data within 400ms");
      assert(elapsed < 3000, `cut shortly after the idle bound (elapsed ${elapsed}ms)`);
      await free();
      assert(await waitFor(() => originCancels === cancelsBefore + 1, 3000), "the origin's cancel() ran");
    } finally {
      await stopApp();
    }
  },
});

Deno.test({
  name: "PUT /mirror: a client that disconnects mid-transfer releases the slot and tears down the origin",
  ...testOpts,
  async fn() {
    // Both bounds off: nothing but the client's disconnect can free the slot.
    const base = await startApp({ mirror: { bodyIdleTimeout: 0, bodyTimeout: 0 } });
    const port = Number(new URL(base).port);
    try {
      // A: the client aborts its fetch().
      {
        const cancelsBefore = originCancels;
        const controller = new AbortController();
        const outcome = mirror(base, "/drip", authHeader("upload"), controller.signal).then(() => "resolved", () => "rejected");
        assert(await waitFor(pinned, 3000), "the slot is pinned while the client is connected");
        await sleep(300);

        const closed = Date.now();
        controller.abort();
        assertEquals(await outcome, "rejected");
        await free(5000);
        assert(Date.now() - closed < 2500, `released promptly after the disconnect (${Date.now() - closed}ms)`);
        assert(await waitFor(() => originCancels === cancelsBefore + 1, 3000), "one origin cancel() for the aborted fetch");
      }

      // B: the client writes the request over a raw socket and closes it.
      {
        const cancelsBefore = originCancels;
        const body = JSON.stringify({ url: "https://1.1.1.1/drip" });
        const conn = await Deno.connect({ hostname: "127.0.0.1", port });
        await conn.write(
          encoder.encode(rawPutHead("/mirror", { Authorization: authHeader("upload"), "Content-Type": "application/json" }, body.length) + body),
        );
        try {
          assert(await waitFor(pinned, 3000), "the slot is pinned while the client is connected");
          await sleep(300);

          const closed = Date.now();
          conn.close();
          await free(5000);
          assert(Date.now() - closed < 2500, `released promptly after the disconnect (${Date.now() - closed}ms)`);
        } finally {
          closeQuietly(conn);
        }
        assert(await waitFor(() => originCancels === cancelsBefore + 1, 3000), "one origin cancel() for the raw connection");
      }
    } finally {
      await stopApp();
    }
  },
});

Deno.test({
  name: "PUT /mirror: a slow but continuously sending origin completes although the transfer outlasts mirror.bodyIdleTimeout",
  ...testOpts,
  async fn() {
    const base = await startApp({ mirror: { bodyIdleTimeout: 800 } });
    try {
      const expectedHash = await sha256Hex(slowBytes);
      const started = Date.now();
      const res = await mirror(base, "/steady", authHeader("upload", expectedHash));
      const elapsed = Date.now() - started;

      assertEquals(res.status, 200);
      const descriptor = (await res.json()) as { sha256: string; size: number };
      assertEquals(descriptor.sha256, expectedHash);
      assertEquals(descriptor.size, slowBytes.length);
      assert(elapsed > steadyDurationMs - 400, `the transfer outlasted the 800ms idle window (elapsed ${elapsed}ms)`);
      await free();
    } finally {
      await stopApp();
    }
  },
});

Deno.test({
  name: "PUT /mirror: mirror.bodyTimeout caps the whole transfer and 0 means no total cap",
  ...testOpts,
  async fn() {
    const expectedHash = await sha256Hex(slowBytes);

    // bodyTimeout 600 cuts an origin that is sending the whole time.
    const capped = await startApp({ mirror: { bodyIdleTimeout: 0, bodyTimeout: 600 } });
    try {
      const started = Date.now();
      const res = await mirror(capped, "/steady", authHeader("upload", expectedHash));
      const elapsed = Date.now() - started;

      assertEquals(res.status, 502);
      assertEquals(res.headers.get("X-Reason"), "Body transfer from origin exceeded 600ms");
      assert(elapsed >= 590, `the cap waits for its window (elapsed ${elapsed}ms)`);
      assert(elapsed < 2500, `cut by the cap, long before the transfer would have ended (elapsed ${elapsed}ms)`);
      await free();
    } finally {
      await stopApp();
    }

    // bodyTimeout 0: no total cap, so the same transfer completes.
    const uncapped = await startApp({ mirror: { bodyIdleTimeout: 0, bodyTimeout: 0 } });
    try {
      const res = await mirror(uncapped, "/steady", authHeader("upload", expectedHash));
      assertEquals(res.status, 200);
      await free();
    } finally {
      await stopApp();
    }
  },
});

Deno.test({
  name: "PUT /mirror: mirror.bodyIdleTimeout 0 disables the inactivity bound",
  ...testOpts,
  async fn() {
    const base = await startApp({ mirror: { bodyIdleTimeout: 0, bodyTimeout: 0 } });
    try {
      // Auth without an x tag: once the origin closes its empty body, the mirror
      // ends in the post-hash x-tag rejection. That is the proof the body phase
      // finished cleanly instead of being cut.
      const outcome = mirror(base, "/stallbody", authHeader("upload")).then((res) => res.text().then(() => res.status), () => -1);
      assert(await waitFor(pinned, 3000), "the slot is pinned");
      await sleep(1500);
      assert(await pinned(), "still pinned after 1.5s: no bound is armed");

      for (const controller of stalledOriginBodies.splice(0)) controller.close();
      await free();
      assertEquals(await outcome, 403);
    } finally {
      await stopApp();
    }
  },
});

Deno.test({
  name: "PUT /mirror: a client that disconnects before the origin responds aborts the fetch and takes no slot",
  ...testOpts,
  async fn() {
    const base = await startApp({});
    try {
      const abortsBefore = originHeaderAborts;
      const controller = new AbortController();
      const outcome = mirror(base, "/stall-headers", authHeader("upload"), controller.signal).then(() => "resolved", () => "rejected");
      let minAvailable = pool.available;
      let staged = false;
      const sample = async () => {
        minAvailable = Math.min(minAvailable, pool.available);
        staged = staged || (await tmpFiles()).length > 0;
        return originHeaderAborts === abortsBefore + 1;
      };

      await sleep(300);
      controller.abort();
      const aborted = await waitFor(sample, 2000);
      await sleep(200); // and nothing is staged afterwards either
      await sample();
      assert(aborted, "the origin saw its request aborted, not left to connectTimeout (30s)");
      assertEquals(await outcome, "rejected");
      assertEquals(minAvailable, 1, "no slot was taken at any point");
      assertEquals(staged, false, "no temp file was staged");
      await free();
    } finally {
      await stopApp();
    }
  },
});

// ---------------------------------------------------------------------------
// PUT /upload and PUT /media: the same bound on a request body the client controls
// ---------------------------------------------------------------------------

/** Sends the head and the first body byte of a PUT and returns the open connection once the slot is pinned. */
async function stalledUpload(port: number, path: string, headers: Record<string, string>): Promise<Deno.TcpConn> {
  const conn = await openStalledUpload(port, rawPutHead(path, headers, 1_000_000));
  assert(await waitFor(pinned, 3000), "the slot is pinned while the client holds its connection open");
  return conn;
}

function assertStalled408(head: string, idleMs: number): void {
  assert(head !== "", "no response within the watchdog window");
  assert(/^HTTP\/1\.1 408\b/.test(head), `expected a 408 status line, got: ${head.split("\r\n")[0]}`);
  assert(
    new RegExp(`^x-reason: Request body stalled: no data received for ${idleMs}ms$`, "im").test(head),
    `expected the X-Reason header in:\n${head}`,
  );
}

Deno.test({
  name: "PUT /upload: a stalled request body is cut with 408 and releases the slot",
  ...testOpts,
  async fn() {
    const base = await startApp({ upload: { requireAuth: false, bodyIdleTimeout: 400 } });
    const port = Number(new URL(base).port);
    try {
      const conn = await stalledUpload(port, "/upload", { "Content-Type": "application/octet-stream" });
      try {
        const started = Date.now();
        const head = await readHead(conn);
        assertStalled408(head, 400);
        assert(Date.now() - started < 3000, `cut shortly after the idle bound (${Date.now() - started}ms)`);
      } finally {
        closeQuietly(conn);
      }
      await free();

      const bytes = encoder.encode("uploads work again after a stalled one"); // not stored yet: 201, not a dedup 200
      assertEquals((await upload(base, bytes)).status, 201);
    } finally {
      await stopApp();
    }
  },
});

Deno.test({
  name: "PUT /upload: a slow but continuously sending client completes although the upload outlasts upload.bodyIdleTimeout",
  ...testOpts,
  async fn() {
    const base = await startApp({ upload: { bodyIdleTimeout: 800 } }); // auth stays required: the x tag is checked after the hash
    const port = Number(new URL(base).port);
    const bytes = new Uint8Array(10);
    try {
      const conn = await Deno.connect({ hostname: "127.0.0.1", port });
      try {
        await conn.write(encoder.encode(rawPutHead("/upload", {
          Authorization: authHeader("upload", await sha256Hex(bytes)),
          "Content-Type": "application/octet-stream",
        }, bytes.length)));
        const started = Date.now();
        const sending = (async () => {
          for (let i = 0; i < bytes.length; i++) {
            await sleep(100);
            try {
              await conn.write(bytes.slice(i, i + 1));
            } catch {
              return; // the server answered early; the assertion below reports it
            }
          }
        })();

        const head = await readHead(conn);
        await sending;
        assert(head !== "", "no response within the watchdog window");
        assert(/^HTTP\/1\.1 201\b/.test(head), `expected a 201 status line, got: ${head.split("\r\n")[0]}`);
        assert(Date.now() - started > 800, `the upload outlasted the idle window (${Date.now() - started}ms)`);
      } finally {
        closeQuietly(conn);
      }
      await free();
    } finally {
      await stopApp();
    }
  },
});

Deno.test({
  name: "PUT /media: a stalled request body is cut with 408",
  ...testOpts,
  async fn() {
    const base = await startApp({
      upload: { bodyIdleTimeout: 400 }, // one bound for both direct upload routes
      media: { enabled: true, requireAuth: false, requirePubkeyInRule: false },
    });
    const port = Number(new URL(base).port);
    try {
      const conn = await stalledUpload(port, "/media", { "Content-Type": "image/png" });
      try {
        const head = await readHead(conn);
        assertStalled408(head, 400);
      } finally {
        closeQuietly(conn);
      }
      await free();
    } finally {
      await stopApp();
    }
  },
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

Deno.test({
  name: "body idle timeout e2e cleanup",
  ...testOpts,
  async fn() {
    globalThis.fetch = realFetch;
    await Promise.race([origin.shutdown(), sleep(3000)]);
    for (const timer of originTimers) clearInterval(timer);
    pool.shutdown();
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  },
});
