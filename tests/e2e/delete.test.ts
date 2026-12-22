/**
 * E2E tests for DELETE /<sha256> (BUD-02/BUD-12).
 *
 * Runs against a real Hono app with a real LibSQL DB, real local storage in a
 * temp dir, and a real upload worker pool (1 worker).
 *
 * All tests share one server instance to avoid pool singleton conflicts.
 * sanitizeOps/sanitizeResources are disabled because the worker pool uses
 * MessagePorts that outlive individual tests (by design — they're reused).
 */

import type { Hono } from "@hono/hono";
import type { Client } from "@libsql/client";
import { assertEquals } from "@std/assert";
import { crypto as stdCrypto } from "@std/crypto";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import type { NostrEvent } from "nostr-tools";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { ConfigSchema } from "../../src/config/schema.ts";
import { countOwners, getBlob, getMediaThumbnail, insertBlob, insertBlobRecord, insertMediaThumbnail } from "../../src/db/blobs.ts";
import { initDb } from "../../src/db/client.ts";
import type { BlossomVariables } from "../../src/middleware/auth.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { initPool } from "../../src/workers/pool.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sk = generateSecretKey();
const sk2 = generateSecretKey();

/** Compute SHA-256 of bytes and return lowercase hex. */
async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = await stdCrypto.subtle.digest(
    "SHA-256",
    data.buffer as ArrayBuffer,
  );
  return encodeHex(new Uint8Array(buf));
}

/** Build a BUD-11 kind 24242 delete auth event for a given hash and secret key. */
function makeDeleteAuth(hash: string, secretKey = sk): NostrEvent {
  const now = Math.floor(Date.now() / 1000);
  return finalizeEvent(
    {
      kind: 24242,
      created_at: now,
      tags: [
        ["t", "delete"],
        ["expiration", String(now + 600)],
        ["x", hash],
      ],
      content: "Delete blob",
    },
    secretKey,
  );
}

/** Encode a Nostr event as Base64url for the Authorization header. */
function encodeAuth(event: NostrEvent): string {
  return `Nostr ${encodeBase64Url(new TextEncoder().encode(JSON.stringify(event)))}`;
}

/** Build a BUD-11 kind 24242 upload auth event for a given hash. */
function makeUploadAuth(hash: string, secretKey = sk): NostrEvent {
  const now = Math.floor(Date.now() / 1000);
  return finalizeEvent(
    {
      kind: 24242,
      created_at: now,
      tags: [
        ["t", "upload"],
        ["expiration", String(now + 600)],
        ["x", hash],
      ],
      content: "Upload blob",
    },
    secretKey,
  );
}

/** Build a valid delete event without the required blob scope. */
function makeUnscopedDeleteAuth(): NostrEvent {
  const now = Math.floor(Date.now() / 1000);
  return finalizeEvent(
    {
      kind: 24242,
      created_at: now,
      tags: [
        ["t", "delete"],
        ["expiration", String(now + 600)],
      ],
      content: "Delete blob",
    },
    sk,
  );
}

// ---------------------------------------------------------------------------
// Shared server setup
// ---------------------------------------------------------------------------

let appWithAuth: Hono<{ Variables: BlossomVariables }>;
let db: Client;
let storageDir: string;
let tmpDir: string;
let blobHash: string;
let cleanup: () => Promise<void>;

// Deno doesn't have a native beforeAll, so we use a setup test that runs first.
// All subsequent tests use sanitizeOps: false, sanitizeResources: false to avoid
// false leak warnings from the persistent MessagePort in the worker pool.
Deno.test({
  name: "e2e setup: initialize shared delete server",
  async fn() {
    tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_delete_" });
    const dbPath = join(tmpDir, "test.db");
    storageDir = join(tmpDir, "blobs");
    const dbConfig = { path: dbPath };

    db = await initDb(dbConfig);
    const storage = new LocalStorage(storageDir);
    await storage.setup();

    // Initialize the pool singleton once — shared across all tests in this file
    const pool = initPool(1, 4, 500, db, dbConfig);

    const config = ConfigSchema.parse({
      publicDomain: "localhost",
      upload: { requireAuth: true, enabled: true },
      delete: { requireAuth: true },
    });

    appWithAuth = await buildApp(db, storage, config);

    // Upload a test blob owned by `sk` so we can test deletion
    const blobData = new TextEncoder().encode("delete test blob content");
    blobHash = await sha256Hex(blobData);
    const uploadAuth = makeUploadAuth(blobHash);

    const uploadRes = await appWithAuth.fetch(
      new Request("http://localhost/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(blobData.byteLength),
          "Content-Type": "text/plain",
          Authorization: encodeAuth(uploadAuth),
        },
        body: blobData,
      }),
    );
    assertEquals(uploadRes.status, 201, "Setup upload must succeed");
    await uploadRes.body?.cancel();

    cleanup = async () => {
      pool.shutdown();
      db.close();
      await Deno.remove(tmpDir, { recursive: true });
    };
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// Test options used for every test — suppress leak detection for the worker pool
const testOpts = { sanitizeOps: false, sanitizeResources: false } as const;

// ---------------------------------------------------------------------------
// DELETE /<sha256> — status code tests
// ---------------------------------------------------------------------------

Deno.test({
  name: "DELETE blob: non-existent hash returns 404",
  async fn() {
    const nonExistentHash = "f".repeat(64);
    const auth = makeDeleteAuth(nonExistentHash);
    const res = await appWithAuth.fetch(
      new Request(`http://localhost/${nonExistentHash}`, {
        method: "DELETE",
        headers: { Authorization: encodeAuth(auth) },
      }),
    );
    assertEquals(res.status, 404);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "DELETE blob: invalid hash format returns 400",
  async fn() {
    const auth = makeDeleteAuth("not-a-valid-hash");
    const res = await appWithAuth.fetch(
      new Request("http://localhost/not-a-valid-hash", {
        method: "DELETE",
        headers: { Authorization: encodeAuth(auth) },
      }),
    );
    assertEquals(res.status, 400);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "DELETE blob: missing auth when required returns 401",
  async fn() {
    // Upload a fresh blob so it exists in the DB
    const freshData = new TextEncoder().encode("auth required test blob xyz");
    const freshHash = await sha256Hex(freshData);
    const uploadAuth = makeUploadAuth(freshHash);

    const uploadRes = await appWithAuth.fetch(
      new Request("http://localhost/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(freshData.byteLength),
          "Content-Type": "text/plain",
          Authorization: encodeAuth(uploadAuth),
        },
        body: freshData,
      }),
    );
    assertEquals(uploadRes.status, 201, "Pre-test upload must succeed");
    await uploadRes.body?.cancel();

    // Now try to DELETE without any Authorization header
    const res = await appWithAuth.fetch(
      new Request(`http://localhost/${freshHash}`, {
        method: "DELETE",
        // No Authorization header
      }),
    );
    assertEquals(res.status, 401);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "DELETE blob: non-owner returns 403",
  async fn() {
    // Upload a blob with sk2 (second key)
    const blobData2 = new TextEncoder().encode("non-owner test blob abc");
    const hash2 = await sha256Hex(blobData2);
    const uploadAuth2 = makeUploadAuth(hash2, sk2);

    const uploadRes = await appWithAuth.fetch(
      new Request("http://localhost/upload", {
        method: "PUT",
        headers: {
          "Content-Length": String(blobData2.byteLength),
          "Content-Type": "text/plain",
          Authorization: encodeAuth(uploadAuth2),
        },
        body: blobData2,
      }),
    );
    assertEquals(uploadRes.status, 201, "Pre-test upload must succeed");
    await uploadRes.body?.cancel();

    // Try to DELETE with sk (original key) — not the owner of this blob
    const deleteAuth = makeDeleteAuth(hash2, sk);
    const res = await appWithAuth.fetch(
      new Request(`http://localhost/${hash2}`, {
        method: "DELETE",
        headers: { Authorization: encodeAuth(deleteAuth) },
      }),
    );
    assertEquals(res.status, 403);
    await res.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "DELETE blob: missing x scope returns 403 and leaves blob retrievable",
  async fn() {
    const auth = makeUnscopedDeleteAuth();
    const denied = await appWithAuth.fetch(
      new Request(`http://localhost/${blobHash}`, {
        method: "DELETE",
        headers: { Authorization: encodeAuth(auth) },
      }),
    );
    assertEquals(denied.status, 403);
    await denied.body?.cancel();

    const stillPresent = await appWithAuth.fetch(
      new Request(`http://localhost/${blobHash}`),
    );
    assertEquals(stillPresent.status, 200);
    await stillPresent.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "DELETE blob: mismatched x scope returns 403 and leaves blob retrievable",
  async fn() {
    const auth = makeDeleteAuth("e".repeat(64));
    const denied = await appWithAuth.fetch(
      new Request(`http://localhost/${blobHash}`, {
        method: "DELETE",
        headers: { Authorization: encodeAuth(auth) },
      }),
    );
    assertEquals(denied.status, 403);
    await denied.body?.cancel();

    const stillPresent = await appWithAuth.fetch(
      new Request(`http://localhost/${blobHash}`, { method: "HEAD" }),
    );
    assertEquals(stillPresent.status, 200);
    await stillPresent.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "DELETE blob: successful deletion returns 204 with empty body",
  async fn() {
    const auth = makeDeleteAuth(blobHash);
    const res = await appWithAuth.fetch(
      new Request(`http://localhost/${blobHash}`, {
        method: "DELETE",
        headers: { Authorization: encodeAuth(auth) },
      }),
    );
    assertEquals(res.status, 204);
    const body = await res.text();
    assertEquals(body, "");
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// DELETE /<sha256> — generated thumbnail guard
// ---------------------------------------------------------------------------

/** Whether a regular file exists at the given path. */
async function fileExists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/**
 * Seed an owned parent blob (image/png, owner `sk`) with an ownerless linked
 * thumbnail (image/webp) plus both files on disk, as /media produces.
 */
async function seedLinkedThumbnail(label: string): Promise<{ parentHash: string; thumbHash: string }> {
  const parentData = new TextEncoder().encode(`${label} parent content`);
  const thumbData = new TextEncoder().encode(`${label} thumbnail content`);
  const parentHash = await sha256Hex(parentData);
  const thumbHash = await sha256Hex(thumbData);
  const now = Math.floor(Date.now() / 1000);

  await insertBlob(db, { sha256: parentHash, size: parentData.byteLength, type: "image/png", uploaded: now, nip94: null }, getPublicKey(sk));
  await insertBlobRecord(db, { sha256: thumbHash, size: thumbData.byteLength, type: "image/webp", uploaded: now, nip94: null });
  await insertMediaThumbnail(db, parentHash, thumbHash);
  await Deno.writeFile(join(storageDir, `${parentHash}.png`), parentData);
  await Deno.writeFile(join(storageDir, `${thumbHash}.webp`), thumbData);

  return { parentHash, thumbHash };
}

Deno.test({
  name: "DELETE blob: sole owner of a linked thumbnail cannot purge it",
  async fn() {
    const { parentHash, thumbHash } = await seedLinkedThumbnail("guard-claim");

    // Make sk2 the thumbnail's sole owner by seeding the owners row directly —
    // generated thumbnails are ownerless until a claim grants ownership.
    await db.execute({
      sql: "INSERT INTO owners (blob, pubkey, uploaded) VALUES (?, ?, ?)",
      args: [thumbHash, getPublicKey(sk2), Math.floor(Date.now() / 1000)],
    });

    const res = await appWithAuth.fetch(
      new Request(`http://localhost/${thumbHash}`, {
        method: "DELETE",
        headers: { Authorization: encodeAuth(makeDeleteAuth(thumbHash, sk2)) },
      }),
    );
    assertEquals(res.status, 204);
    assertEquals(await res.text(), "");

    // The claimant's owner row is gone, but the blob, link, and file survive.
    assertEquals((await getBlob(db, thumbHash))?.sha256, thumbHash);
    assertEquals(await countOwners(db, thumbHash), 0);
    assertEquals((await getMediaThumbnail(db, parentHash))?.sha256, thumbHash);
    assertEquals(await fileExists(join(storageDir, `${thumbHash}.webp`)), true);

    const stillPresent = await appWithAuth.fetch(new Request(`http://localhost/${thumbHash}`));
    assertEquals(stillPresent.status, 200);
    await stillPresent.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "DELETE blob: purging the parent removes a claimed thumbnail",
  async fn() {
    const { parentHash, thumbHash } = await seedLinkedThumbnail("guard-cascade");

    // A claimant owns the thumbnail — the purge must still remove it with its parent.
    await db.execute({
      sql: "INSERT INTO owners (blob, pubkey, uploaded) VALUES (?, ?, ?)",
      args: [thumbHash, getPublicKey(sk2), Math.floor(Date.now() / 1000)],
    });

    const res = await appWithAuth.fetch(
      new Request(`http://localhost/${parentHash}`, {
        method: "DELETE",
        headers: { Authorization: encodeAuth(makeDeleteAuth(parentHash, sk)) },
      }),
    );
    assertEquals(res.status, 204);
    await res.body?.cancel();

    // The parent purge cascades: both blob rows, the link row, and both files are gone.
    assertEquals(await getBlob(db, parentHash), null);
    assertEquals(await getBlob(db, thumbHash), null);
    const links = await db.execute({
      sql: "SELECT COUNT(*) FROM media_thumbnails WHERE parent_sha256 = ?",
      args: [parentHash],
    });
    assertEquals(Number(links.rows[0][0]), 0);
    assertEquals(await fileExists(join(storageDir, `${parentHash}.png`)), false);
    assertEquals(await fileExists(join(storageDir, `${thumbHash}.webp`)), false);

    const gone = await appWithAuth.fetch(new Request(`http://localhost/${thumbHash}`));
    assertEquals(gone.status, 404);
    await gone.body?.cancel();
  },
  ...testOpts,
});

Deno.test({
  name: "DELETE blob: a thumbnail whose parent is gone deletes normally",
  async fn() {
    const { parentHash, thumbHash } = await seedLinkedThumbnail("guard-unlinked");

    await db.execute({
      sql: "INSERT INTO owners (blob, pubkey, uploaded) VALUES (?, ?, ?)",
      args: [thumbHash, getPublicKey(sk2), Math.floor(Date.now() / 1000)],
    });

    // Drop the parent's thumbnail link row — without it the thumbnail is no
    // longer the thumbnail of a stored parent and deletes like any owned blob.
    await db.execute({
      sql: "DELETE FROM media_thumbnails WHERE parent_sha256 = ?",
      args: [parentHash],
    });

    const res = await appWithAuth.fetch(
      new Request(`http://localhost/${thumbHash}`, {
        method: "DELETE",
        headers: { Authorization: encodeAuth(makeDeleteAuth(thumbHash, sk2)) },
      }),
    );
    assertEquals(res.status, 204);
    await res.body?.cancel();

    assertEquals(await getBlob(db, thumbHash), null);
    assertEquals(await fileExists(join(storageDir, `${thumbHash}.webp`)), false);
  },
  ...testOpts,
});

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

Deno.test({
  name: "e2e teardown: shutdown shared delete server",
  async fn() {
    await cleanup();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});
