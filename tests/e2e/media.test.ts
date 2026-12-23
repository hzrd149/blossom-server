/**
 * E2E tests for PUT /media (BUD-05) and HEAD /media (BUD-06-style preflight).
 *
 * Runs against a real Hono app with a real LibSQL DB, real local storage in a
 * temp dir, and a real upload worker pool (1 worker).
 *
 * All tests share one server instance to avoid pool singleton conflicts.
 * sanitizeOps/sanitizeResources are disabled because the worker pool uses
 * MessagePorts that outlive individual tests (by design — they're reused).
 *
 * Tests use a restricted storage config (image/* and video/* only) so that
 * application/x-executable triggers 415 Unsupported Media Type.
 */

import { assert, assertEquals, assertMatch } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { crypto as stdCrypto } from "@std/crypto";
import { join } from "@std/path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { NostrEvent } from "nostr-tools";
import sharp from "sharp";
import { initDb } from "../../src/db/client.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { initPool } from "../../src/workers/pool.ts";
import { buildApp } from "../../src/server.ts";
import { ConfigSchema } from "../../src/config/schema.ts";
import type { Hono } from "@hono/hono";
import type { Client } from "@libsql/client";
import type { BlossomVariables } from "../../src/middleware/auth.ts";
import { deleteBlob, getMediaDerivative, getMediaThumbnail } from "../../src/db/blobs.ts";
import { mediaGate } from "../../src/optimize/limits.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sk = generateSecretKey();
const _pk = getPublicKey(sk);
const unlistedSk = generateSecretKey();

/** Compute SHA-256 of bytes and return lowercase hex. */
async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = await stdCrypto.subtle.digest(
    "SHA-256",
    data.buffer as ArrayBuffer,
  );
  return encodeHex(new Uint8Array(buf));
}

/** Build a BUD-11 kind 24242 media auth event. */
function makeMediaAuth(
  opts: { hash?: string; expiration?: number } = {},
  secretKey = sk,
): NostrEvent {
  const now = Math.floor(Date.now() / 1000);
  const tags: string[][] = [
    ["t", "media"],
    ["expiration", String(opts.expiration ?? now + 600)],
  ];
  if (opts.hash) tags.push(["x", opts.hash]);
  return finalizeEvent({
    kind: 24242,
    created_at: now,
    tags,
    content: "Upload media",
  }, secretKey);
}

/** Encode event as Base64url for the Authorization header. */
function encodeAuth(event: NostrEvent): string {
  return `Nostr ${encodeBase64Url(new TextEncoder().encode(JSON.stringify(event)))}`;
}

// ---------------------------------------------------------------------------
// Shared server setup
// ---------------------------------------------------------------------------

// Test options used for every test — suppress leak detection for the worker pool
const testOpts = { sanitizeOps: false, sanitizeResources: false } as const;

let app: Hono<{ Variables: BlossomVariables }>;
let restrictedApp: Hono<{ Variables: BlossomVariables }>;
let db: Client;
let storage: LocalStorage;
let tmpDir: string;
let cleanup: () => Promise<void>;

Deno.test({
  name: "media e2e setup: initialize shared server",
  async fn() {
    tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_media_" });
    const dbPath = join(tmpDir, "test.db");
    const storageDir = join(tmpDir, "blobs");
    const dbConfig = { path: dbPath };

    db = await initDb(dbConfig);
    storage = new LocalStorage(storageDir);
    await storage.setup();

    // Initialize the pool singleton once — shared across all tests in this file
    const pool = initPool(1, 4, 500, db, dbConfig);

    // Use restricted storage rules so application/x-executable triggers 415
    const config = ConfigSchema.parse({
      publicDomain: "localhost",
      storage: {
        rules: [
          { type: "image/*", expiration: "1 month" },
          { type: "video/*", expiration: "1 week" },
        ],
      },
      upload: {
        requireAuth: false,
        enabled: true,
        requirePubkeyInRule: true,
      },
      media: {
        enabled: true,
        requireAuth: false,
        requirePubkeyInRule: false,
        maxSize: 10_000_000,
        tmpDir: join(tmpDir, "media-tmp"),
      },
    });

    app = await buildApp(db, storage, config);

    const restrictedConfig = ConfigSchema.parse({
      publicDomain: "localhost",
      storage: {
        rules: [
          { type: "image/*", expiration: "1 month", pubkeys: [_pk] },
        ],
      },
      upload: { requireAuth: false, requirePubkeyInRule: false },
      media: {
        enabled: true,
        requireAuth: false,
        requirePubkeyInRule: true,
        maxSize: 10_000_000,
      },
    });
    restrictedApp = await buildApp(db, storage, restrictedConfig);

    cleanup = async () => {
      pool.shutdown();
      db.close();
      await Deno.remove(tmpDir, { recursive: true });
    };
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /media: rejects saturated processing without reading the body; preflight also reports busy",
  async fn() {
    const a = mediaGate.tryAcquire()!;
    const b = mediaGate.tryAcquire()!;
    let cancelled = false;
    try {
      const res = await app.fetch(
        new Request("http://localhost/media", {
          method: "PUT",
          headers: { "Content-Length": "1", "Content-Type": "image/png" },
          body: new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        }),
      );
      assertEquals(res.status, 503);
      assertEquals(cancelled, true);
      await res.body?.cancel();
      const preflight = await app.fetch(new Request("http://localhost/media", { method: "HEAD" }));
      assertEquals(preflight.status, 503);
      await preflight.body?.cancel();
    } finally {
      a();
      b();
    }
    assertEquals(mediaGate.available, true);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /media: unsupported input cleans staged files and releases processing capacity",
  async fn() {
    const res = await app.fetch(
      new Request("http://localhost/media", {
        method: "PUT",
        headers: { "Content-Length": "4", "Content-Type": "image/png" },
        body: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    assertEquals(res.status, 422);
    await res.body?.cancel();
    assertEquals(mediaGate.available, true);
    const entries = [];
    for await (const entry of Deno.readDir(join(tmpDir, "blobs", ".tmp"))) entries.push(entry.name);
    assertEquals(entries, []);
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /media: stale derivative mapping is replaced after re-optimization",
  async fn() {
    const png = new Uint8Array(
      await sharp({
        create: {
          width: 1,
          height: 1,
          channels: 4,
          background: { r: 255, g: 0, b: 0, alpha: 1 },
        },
      }).png().toBuffer(),
    );
    const originalHash = await sha256Hex(png);
    const staleOptimizedHash = "d".repeat(64);

    await db.execute("PRAGMA foreign_keys=OFF");
    await db.execute({
      sql: "INSERT OR REPLACE INTO media_derivatives (original_sha256, optimized_sha256) VALUES (?, ?)",
      args: [originalHash, staleOptimizedHash],
    });
    await db.execute("PRAGMA foreign_keys=ON");

    const res = await app.fetch(
      new Request("http://localhost/media", {
        method: "PUT",
        headers: {
          "Content-Length": String(png.byteLength),
          "Content-Type": "image/png",
          "X-SHA-256": originalHash,
        },
        body: png,
      }),
    );

    assertEquals(res.status, 201);
    const descriptor = await res.json() as { sha256: string };
    assertEquals(
      await getMediaDerivative(db, originalHash),
      descriptor.sha256,
    );
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /media — hash mismatch (409)
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /media: mismatched X-SHA-256 returns 409 Conflict",
  async fn() {
    // Use a minimal valid PNG so the upload reaches the worker.
    // The worker computes the real hash and rejects because X-SHA-256 is wrong.
    const pngHeader = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a, // PNG signature
      0x00,
      0x00,
      0x00,
      0x0d,
      0x49,
      0x48,
      0x44,
      0x52, // IHDR chunk
      0x00,
      0x00,
      0x00,
      0x01,
      0x00,
      0x00,
      0x00,
      0x01, // 1x1
      0x08,
      0x02,
      0x00,
      0x00,
      0x00,
      0x90,
      0x77,
      0x53,
      0xde, // 8bit RGB
      0x00,
      0x00,
      0x00,
      0x0c,
      0x49,
      0x44,
      0x41,
      0x54, // IDAT chunk
      0x08,
      0xd7,
      0x63,
      0xf8,
      0xcf,
      0xc0,
      0x00,
      0x00,
      0x00,
      0x02,
      0x00,
      0x01,
      0xe2,
      0x21,
      0xbc,
      0x33,
      0x00,
      0x00,
      0x00,
      0x00,
      0x49,
      0x45,
      0x4e,
      0x44, // IEND chunk
      0xae,
      0x42,
      0x60,
      0x82,
    ]);
    const realHash = await sha256Hex(pngHeader);
    const wrongHash = "c".repeat(64);
    // Auth must include the real hash in x tag (media requires x tags)
    const auth = makeMediaAuth({ hash: realHash });

    const res = await app.fetch(
      new Request("http://localhost/media", {
        method: "PUT",
        headers: {
          "Content-Length": String(pngHeader.byteLength),
          "Content-Type": "image/png",
          "X-SHA-256": wrongHash,
          Authorization: encodeAuth(auth),
        },
        body: pngHeader.slice(),
      }),
    );
    assertEquals(res.status, 409);
    const reason = res.headers.get("X-Reason") ?? "";
    assertMatch(reason, /[Hh]ash mismatch/);
    await res.body?.cancel();
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /media — oversized Content-Length (413)
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /media: oversized Content-Length returns 413",
  async fn() {
    const body = new Uint8Array(100);
    const hash = await sha256Hex(body);
    const auth = makeMediaAuth({ hash });

    const res = await app.fetch(
      new Request("http://localhost/media", {
        method: "PUT",
        headers: {
          "Content-Length": "999999999",
          "Content-Type": "image/png",
          "X-SHA-256": hash,
          Authorization: encodeAuth(auth),
        },
        body: body.slice(),
      }),
    );
    assertEquals(res.status, 413);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /media: streamed bytes exceeding maxSize return 413",
  async fn() {
    const smallDb = await initDb({ path: join(tmpDir, "stream-maxsize.db") });
    const smallStorage = new LocalStorage(join(tmpDir, "blobs-stream-maxsize"));
    await smallStorage.setup();
    const smallConfig = ConfigSchema.parse({
      publicDomain: "localhost",
      storage: { rules: [{ type: "image/*", expiration: "1 month" }] },
      upload: { requireAuth: false, enabled: true },
      media: {
        enabled: true,
        requireAuth: false,
        requirePubkeyInRule: false,
        maxSize: 100,
        tmpDir: join(tmpDir, "media-stream-maxsize"),
      },
    });
    const smallApp = await buildApp(smallDb, smallStorage, smallConfig);

    try {
      const res = await smallApp.fetch(
        new Request("http://localhost/media", {
          method: "PUT",
          headers: {
            "Content-Length": "100",
            "Content-Type": "image/png",
          },
          body: new Uint8Array(101),
        }),
      );
      assertEquals(res.status, 413);
      await res.body?.cancel();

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

// ---------------------------------------------------------------------------
// PUT /media — disallowed MIME type (415)
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /media: disallowed MIME type returns 415",
  async fn() {
    const body = new Uint8Array(100);
    const hash = await sha256Hex(body);
    const auth = makeMediaAuth({ hash });

    const res = await app.fetch(
      new Request("http://localhost/media", {
        method: "PUT",
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "application/x-executable",
          "X-SHA-256": hash,
          Authorization: encodeAuth(auth),
        },
        body: body.slice(),
      }),
    );
    assertEquals(res.status, 415);
    await res.body?.cancel();
  },
  ...testOpts,
});

for (
  const contentType of [
    'Multipart/Mixed; boundary="blossom-boundary"',
    "Application/X-Www-Form-Urlencoded; charset=UTF-8",
  ]
) {
  Deno.test({
    name: `PUT /media: rejects and cancels envelope ${contentType} before malformed auth`,
    async fn() {
      let cancelCount = 0;
      let pullCount = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        pull() {
          pullCount++;
          throw new Error("rejected media envelope must not be pulled");
        },
        cancel() {
          cancelCount++;
        },
      });

      const res = await app.fetch(
        new Request("http://localhost/media", {
          method: "PUT",
          headers: {
            "Content-Length": "3",
            "Content-Type": contentType,
            Authorization: "Nostr not-valid-base64url%",
          },
          body,
        }),
      );

      assertEquals(res.status, 415);
      assertEquals(cancelCount, 1);
      assertEquals(pullCount, 0);
      assertMatch(res.headers.get("X-Reason") ?? "", /^[\x20-\x7e]+$/);
      await res.body?.cancel();
    },
    ...testOpts,
  });
}

// ---------------------------------------------------------------------------
// HEAD /media — acceptable request (200)
// ---------------------------------------------------------------------------

Deno.test({
  name: "HEAD /media: acceptable request returns 200",
  async fn() {
    const res = await app.fetch(
      new Request("http://localhost/media", { method: "HEAD" }),
    );
    assertEquals(res.status, 200);
    await res.body?.cancel();
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// HEAD /media — oversized X-Content-Length (413)
// ---------------------------------------------------------------------------

Deno.test({
  name: "HEAD /media: oversized X-Content-Length returns 413",
  async fn() {
    const res = await app.fetch(
      new Request("http://localhost/media", {
        method: "HEAD",
        headers: { "X-Content-Length": "999999999" },
      }),
    );
    assertEquals(res.status, 413);
    await res.body?.cancel();
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// HEAD /media — disallowed X-Content-Type (415)
// ---------------------------------------------------------------------------

Deno.test({
  name: "HEAD /media: disallowed X-Content-Type returns 415",
  async fn() {
    const res = await app.fetch(
      new Request("http://localhost/media", {
        method: "HEAD",
        headers: { "X-Content-Type": "application/x-executable" },
      }),
    );
    assertEquals(res.status, 415);
    await res.body?.cancel();
  },
  ...testOpts,
});

for (
  const contentType of [
    'Multipart/Related; boundary="blossom-boundary"',
    "Application/X-Www-Form-Urlencoded; charset=UTF-8",
  ]
) {
  Deno.test({
    name: `HEAD /media: rejects envelope X-Content-Type ${contentType}`,
    async fn() {
      const res = await app.fetch(
        new Request("http://localhost/media", {
          method: "HEAD",
          headers: { "X-Content-Type": contentType },
        }),
      );

      assertEquals(res.status, 415);
      assertMatch(res.headers.get("X-Reason") ?? "", /^[\x20-\x7e]+$/);
    },
    ...testOpts,
  });
}

Deno.test({
  name: "HEAD /media: X-Content-Type takes precedence over Content-Type",
  async fn() {
    const res = await app.fetch(
      new Request("http://localhost/media", {
        method: "HEAD",
        headers: {
          "X-Content-Type": "image/png",
          "Content-Type": "multipart/form-data",
        },
      }),
    );

    assertEquals(res.status, 200);
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /media: falls back to envelope Content-Type",
  async fn() {
    const res = await app.fetch(
      new Request("http://localhost/media", {
        method: "HEAD",
        headers: { "Content-Type": "multipart/form-data; boundary=fallback" },
      }),
    );

    assertEquals(res.status, 415);
    assertMatch(res.headers.get("X-Reason") ?? "", /^[\x20-\x7e]+$/);
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /media: media rule allows an explicitly listed pubkey",
  async fn() {
    const res = await restrictedApp.fetch(
      new Request("http://localhost/media", {
        method: "HEAD",
        headers: {
          "X-Content-Type": "image/png",
          Authorization: encodeAuth(makeMediaAuth()),
        },
      }),
    );
    assertEquals(res.status, 200);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "HEAD /media: media rule rejects an unlisted pubkey",
  async fn() {
    const res = await restrictedApp.fetch(
      new Request("http://localhost/media", {
        method: "HEAD",
        headers: {
          "X-Content-Type": "image/png",
          Authorization: encodeAuth(makeMediaAuth({}, unlistedSk)),
        },
      }),
    );
    assertEquals(res.status, 401);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /media: media rule rejects an unlisted pubkey before processing",
  async fn() {
    const body = new Uint8Array(100);
    const hash = await sha256Hex(body);
    const res = await restrictedApp.fetch(
      new Request("http://localhost/media", {
        method: "PUT",
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "image/png",
          Authorization: encodeAuth(makeMediaAuth({ hash }, unlistedSk)),
        },
        body: body.slice(),
      }),
    );
    assertEquals(res.status, 401);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "PUT /media: media rule allows a listed pubkey through admission",
  async fn() {
    const body = new Uint8Array(100);
    const hash = await sha256Hex(body);
    const res = await restrictedApp.fetch(
      new Request("http://localhost/media", {
        method: "PUT",
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "image/png",
          "X-SHA-256": "c".repeat(64),
          Authorization: encodeAuth(makeMediaAuth({ hash })),
        },
        body: body.slice(),
      }),
    );
    assertEquals(res.status, 409);
    await res.body?.cancel();
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// PUT /media — thumbnails: one stored file per hash
// ---------------------------------------------------------------------------

Deno.test({
  name: "PUT /media: a thumbnail whose bytes are already stored is linked, not committed twice",
  async fn() {
    // Large enough to be shrunk, so /media generates a thumbnail for the optimized output.
    const png = new Uint8Array(
      await sharp({
        create: { width: 800, height: 600, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
      }).png().toBuffer(),
    );
    const putMedia = () =>
      app.fetch(
        new Request("http://localhost/media", {
          method: "PUT",
          headers: { "Content-Length": String(png.byteLength), "Content-Type": "image/png" },
          body: png.slice(),
        }),
      );
    const filesFor = async (hash: string): Promise<string[]> => {
      const names = [];
      for await (const entry of Deno.readDir(storage.dir)) {
        if (entry.name.startsWith(hash)) names.push(entry.name);
      }
      return names.sort();
    };
    const thumbOf = (descriptor: { nip94: string[][] }): string => {
      const tag = descriptor.nip94.find((candidate) => candidate[0] === "thumb");
      assert(tag, "expected a thumb tag");
      return tag[2];
    };

    const first = await putMedia();
    assertEquals(first.status, 201);
    const firstDescriptor = await first.json() as { sha256: string; nip94: string[][] };
    const thumbHash = thumbOf(firstDescriptor);
    assertEquals((await getMediaThumbnail(db, firstDescriptor.sha256))?.sha256, thumbHash);
    const firstThumbFiles = await filesFor(thumbHash);
    assertEquals(firstThumbFiles.length, 1);

    // The stored thumbnail bytes, fetched as any client can.
    const stored = await app.fetch(new Request(`http://localhost/${thumbHash}`));
    assertEquals(stored.status, 200);
    const thumbBytes = new Uint8Array(await stored.arrayBuffer());
    assertEquals(await sha256Hex(thumbBytes), thumbHash);

    // Remove the parent and its thumbnail the way DELETE does: rows, then files.
    assertEquals(await deleteBlob(db, firstDescriptor.sha256), true);
    assertEquals(await deleteBlob(db, thumbHash), true);
    for (const name of [...firstThumbFiles, ...(await filesFor(firstDescriptor.sha256))]) {
      await Deno.remove(join(storage.dir, name));
    }

    // The same bytes arrive through /upload under another type and are stored as <thumb>.png.
    const uploadApp = await buildApp(
      db,
      storage,
      ConfigSchema.parse({
        publicDomain: "localhost",
        storage: { rules: [{ type: "image/*", expiration: "1 month" }] },
        upload: { requireAuth: false, enabled: true },
      }),
    );
    const upload = await uploadApp.fetch(
      new Request("http://localhost/upload", {
        method: "PUT",
        headers: { "Content-Length": String(thumbBytes.byteLength), "Content-Type": "image/png" },
        body: thumbBytes.slice(),
      }),
    );
    assertEquals(upload.status, 201);
    await upload.body?.cancel();
    assertEquals(await filesFor(thumbHash), [`${thumbHash}.png`]);

    // /media derives the same thumbnail again: linked to the new parent, not committed a second time.
    const second = await putMedia();
    assertEquals(second.status, 201);
    const secondDescriptor = await second.json() as { sha256: string; nip94: string[][] };
    assertEquals(secondDescriptor.sha256, firstDescriptor.sha256);
    assertEquals(thumbOf(secondDescriptor), thumbHash);
    assertEquals(secondDescriptor.nip94.find(([key]) => key === "thumb")?.[1], `http://localhost/${thumbHash}.png`);
    assertEquals((await getMediaThumbnail(db, secondDescriptor.sha256))?.sha256, thumbHash);
    assertEquals(await filesFor(thumbHash), [`${thumbHash}.png`]);
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

Deno.test({
  name: "media e2e teardown: cleanup",
  async fn() {
    await cleanup();
  },
  ...testOpts,
});
