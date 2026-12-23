/**
 * E2E: the dedup grants of PUT /mirror and PUT /media against a concurrent DELETE.
 *
 * A dedup grant reads the stored row of the blob the request has just proved possession of, then
 * writes an owner row. A DELETE or prune cycle that removes the row and its file between the two
 * leaves the grant to re-create the row without a file. PUT /upload holds the hash's lease around
 * the lookup and the grant; these tests hold the mirror and media grants to the same standard.
 *
 * The interleaving is injected at the database boundary. The app runs on a Client that, the first
 * time a route reads the stored row, sends the owner's DELETE of that hash. The DELETE takes the
 * hash's lease like any other: it runs at once when the route holds none, which is the open window,
 * and otherwise it waits until the grant is done, which is what the lease is for.
 *
 * Every test starts its own app on a real database, local storage and the shared worker pool.
 * sanitizeOps/sanitizeResources are off because the pool's MessagePorts outlive individual tests.
 */

import type { Hono } from "@hono/hono";
import type { Client, InStatement } from "@libsql/client";
import { assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { crypto as stdCrypto } from "@std/crypto";
import { join } from "@std/path";
import type { NostrEvent } from "nostr-tools";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import sharp from "sharp";
import { type Config, ConfigSchema } from "../../src/config/schema.ts";
import { getBlob, getMediaDerivative } from "../../src/db/blobs.ts";
import { initDb } from "../../src/db/client.ts";
import type { BlossomVariables } from "../../src/middleware/auth.ts";
import { buildApp } from "../../src/server.ts";
import { withBlobLock } from "../../src/storage/blob-lock.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { initPool } from "../../src/workers/pool.ts";

const testOpts = { sanitizeOps: false, sanitizeResources: false } as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Compute SHA-256 of bytes and return lowercase hex. */
async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = await stdCrypto.subtle.digest("SHA-256", data.buffer as ArrayBuffer);
  return encodeHex(new Uint8Array(buf));
}

/** A BUD-11 kind 24242 auth event for endpoint kind `tTag`, scoped to `xTag`. */
function authHeader(tTag: string, xTag: string, secretKey: Uint8Array): string {
  const now = Math.floor(Date.now() / 1000);
  const event: NostrEvent = finalizeEvent(
    { kind: 24242, created_at: now, tags: [["t", tTag], ["expiration", String(now + 600)], ["x", xTag]], content: "dedup grant test" },
    secretKey,
  );
  return `Nostr ${encodeBase64Url(new TextEncoder().encode(JSON.stringify(event)))}`;
}

/** Pubkeys owning `hash`, sorted. */
async function ownersOf(db: Client, hash: string): Promise<string[]> {
  const rs = await db.execute({ sql: "SELECT pubkey FROM owners WHERE blob = ? ORDER BY pubkey", args: [hash] });
  return rs.rows.map((row) => row[0] as string);
}

/** Stored file names for `hash`, sorted. */
async function storedFiles(storage: LocalStorage, hash: string): Promise<string[]> {
  return (await Array.fromAsync(Deno.readDir(storage.dir))).map((entry) => entry.name).filter((name) => name.startsWith(hash)).sort();
}

/** The statement getBlob() reads one blob row with. */
const BLOB_ROW_READ = "SELECT sha256, size, type, uploaded, nip94 FROM blobs WHERE sha256 = ?";

/**
 * A Client for the app that, the first time a route reads the stored row of `hash`, runs `onRead`
 * before the route sees the answer: the window between a dedup grant's lookup and its write.
 */
function clientHookedOnRowRead(db: Client, hash: string, onRead: () => Promise<void>): Client {
  let armed = true;
  return new Proxy(db, {
    get(target, property) {
      if (property === "execute") {
        return async (query: InStatement) => {
          const result = await target.execute(query);
          if (
            armed && typeof query !== "string" && query.sql === BLOB_ROW_READ && Array.isArray(query.args) && query.args[0] === hash &&
            result.rows.length > 0
          ) {
            armed = false;
            await onRead();
          }
          return result;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

interface Server {
  db: Client;
  storage: LocalStorage;
  tmpDir: string;
  /** Builds the app on a Client that sends the owner's DELETE of `hash` once a route has read its stored row. */
  appWithDeleteOnRowRead(
    hash: string,
    ownerSk: Uint8Array,
    config: Config,
  ): Promise<{ app: Hono<{ Variables: BlossomVariables }>; deletion: () => Promise<Response> }>;
}

async function withServer(fn: (server: Server) => Promise<void>): Promise<void> {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_dedupgrant_" });
  const dbPath = join(tmpDir, "test.db");
  const db = await initDb({ path: dbPath });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const pool = initPool(1, 4, 500, db, { path: dbPath });

  const appWithDeleteOnRowRead: Server["appWithDeleteOnRowRead"] = async (hash, ownerSk, config) => {
    let deletion: Promise<Response> | undefined;
    const hooked = clientHookedOnRowRead(db, hash, async () => {
      // Whether the hash is leased right now decides if the DELETE can run. A lease that nobody
      // holds is taken within the microtasks that still run in this turn.
      let leaseFree = false;
      withBlobLock(hooked, hash, () => {
        leaseFree = true;
        return Promise.resolve();
      });
      deletion = Promise.resolve(
        app.fetch(
          new Request(`http://localhost/${hash}`, { method: "DELETE", headers: { Authorization: authHeader("delete", hash, ownerSk) } }),
        ),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      // Under the route's lease the DELETE waits for the grant and the test awaits it after the
      // response. Without a lease it lands inside the window, before the route's write.
      if (leaseFree) await deletion;
    });
    const app: Hono<{ Variables: BlossomVariables }> = await buildApp(hooked, storage, config);
    return { app, deletion: () => deletion! };
  };

  try {
    await fn({ db, storage, tmpDir, appWithDeleteOnRowRead });
  } finally {
    pool.shutdown();
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
}

/** A config where deletion needs auth, with `extra` for the route under test. */
function testConfig(extra: Record<string, unknown>): Config {
  return ConfigSchema.parse({
    publicDomain: "localhost",
    storage: { rules: [{ type: "*", expiration: "1 month" }] },
    upload: { requireAuth: false, enabled: true },
    delete: { requireAuth: true },
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// PUT /mirror
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /mirror: a DELETE between the dedup lookup and the ownership grant leaves no row without its file",
  async fn() {
    await withServer(async ({ db, storage, appWithDeleteOnRowRead }) => {
      const bytes = new TextEncoder().encode("mirrored twice, deleted in between");
      const hash = await sha256Hex(bytes);
      const ownerSk = generateSecretKey();
      const otherSk = generateSecretKey();
      const originalFetch = globalThis.fetch;
      globalThis.fetch = () => Promise.resolve(new Response(bytes.slice(), { headers: { "Content-Type": "text/plain" } }));
      const { app, deletion } = await appWithDeleteOnRowRead(
        hash,
        ownerSk,
        testConfig({ mirror: { enabled: true, requireAuth: true } }),
      );

      try {
        const mirror = (secretKey: Uint8Array) =>
          app.fetch(
            new Request("http://localhost/mirror", {
              method: "PUT",
              headers: { "Content-Type": "application/json", Authorization: authHeader("upload", hash, secretKey) },
              body: JSON.stringify({ url: "https://1.1.1.1/blob" }),
            }),
          );

        const first = await mirror(ownerSk);
        assertEquals(first.status, 200);
        const stored = await first.json();

        // The second mirror proves possession of the stored bytes; the owner's DELETE lands on its lookup.
        const second = await mirror(otherSk);
        assertEquals(second.status, 200);
        assertEquals(await second.json(), stored);
        assertEquals((await deletion()).status, 204);
      } finally {
        globalThis.fetch = originalFetch;
      }

      // The grant came first, so the owner only gave up their own copy: the blob stays for the new owner, file included.
      assertEquals(await ownersOf(db, hash), [getPublicKey(otherSk)]);
      assertEquals((await getBlob(db, hash))?.sha256, hash);
      assertEquals(await storedFiles(storage, hash), [`${hash}.txt`]);
    });
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /media
// ---------------------------------------------------------------------------

/** A 1x1 PNG whose optimized form /media derives deterministically. */
async function onePixelPng(): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(
    await sharp({ create: { width: 1, height: 1, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer(),
  );
}

const mediaConfig = (tmpDir: string) =>
  testConfig({
    media: { enabled: true, requireAuth: false, requirePubkeyInRule: false, thumbnail: { enabled: false }, tmpDir: join(tmpDir, "media-tmp") },
  });

function putMedia(
  app: Hono<{ Variables: BlossomVariables }>,
  png: Uint8Array,
  originalHash: string,
  secretKey: Uint8Array,
): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request("http://localhost/media", {
        method: "PUT",
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(png.byteLength),
          Authorization: authHeader("media", originalHash, secretKey),
        },
        body: png.slice(),
      }),
    ),
  );
}

for (const via of ["derivative mapping", "stored optimized blob"] as const) {
  Deno.test({
    name: `PUT /media: a DELETE between the dedup lookup through the ${via} and the ownership grant leaves no row without its file`,
    async fn() {
      await withServer(async ({ db, storage, tmpDir, appWithDeleteOnRowRead }) => {
        const png = await onePixelPng();
        const originalHash = await sha256Hex(png);
        const ownerSk = generateSecretKey();
        const otherSk = generateSecretKey();
        const config = mediaConfig(tmpDir);

        // The owner's first upload stores the optimized blob and maps the original to it.
        const first = await putMedia(await buildApp(db, storage, config), png, originalHash, ownerSk);
        assertEquals(first.status, 201);
        const stored = await first.json() as { sha256: string };
        assertEquals(await getMediaDerivative(db, originalHash), stored.sha256);
        if (via === "stored optimized blob") {
          // Without the mapping the next upload optimizes again and dedups on the stored optimized blob.
          await db.execute({ sql: "DELETE FROM media_derivatives WHERE original_sha256 = ?", args: [originalHash] });
        }

        // The second upload derives the same optimized blob; the owner's DELETE lands on the dedup lookup.
        const { app, deletion } = await appWithDeleteOnRowRead(stored.sha256, ownerSk, config);
        const second = await putMedia(app, png, originalHash, otherSk);
        assertEquals(second.status, 201);
        assertEquals((await second.json() as { sha256: string }).sha256, stored.sha256);
        assertEquals((await deletion()).status, 204);

        // The grant came first, so the owner only gave up their own copy: the blob stays for the new owner, file included.
        assertEquals((await getBlob(db, stored.sha256))?.sha256, stored.sha256);
        assertEquals(await storedFiles(storage, stored.sha256), [`${stored.sha256}.webp`]);
        assertEquals(await ownersOf(db, stored.sha256), [getPublicKey(otherSk)]);
        assertEquals(await getMediaDerivative(db, originalHash), stored.sha256);
      });
    },
    ...testOpts,
  });
}
