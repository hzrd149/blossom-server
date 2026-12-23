import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import type { Client } from "@libsql/client";
import { initDb } from "../../src/db/client.ts";
import {
  getBlob,
  getBlobsForPrune,
  getMediaThumbnailsForParent,
  getOwnerlessBlobCandidates,
  insertBlob,
  insertBlobRecord,
  insertMediaThumbnail,
  touchBlob,
} from "../../src/db/blobs.ts";
import type { StorageRule } from "../../src/config/schema.ts";
import { createPruneState, pruneStorage } from "../../src/prune/prune.ts";
import type { IBlobStorage } from "../../src/storage/interface.ts";
import { OperationMetrics } from "../../src/metrics/operations.ts";
import { withBlobLock } from "../../src/storage/blob-lock.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { insertReport, listAllReports } from "../../src/db/reports.ts";
import { dismissReport } from "../../src/db/admin.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;

for (const ownerless of [false, true]) {
  Deno.test(`pruneStorage retains active and dismissed reports after ${ownerless ? "ownerless" : "expiry"} deletion`, async () => {
    await withDb(async (db) => {
      await seed(db, 2, 30 * DAY);
      for (let i = 0; i < 2; i++) {
        await insertReport(db, { event_id: sha(i + 10), reporter: "a".repeat(64), blob: sha(i), type: "spam", content: "", created: 1 });
      }
      const reports = await listAllReports(db);
      await dismissReport(db, reports[0].id);
      const retained = await listAllReports(db);
      if (ownerless) await db.execute("DELETE FROM owners");
      const result = await pruneStorage(db, recordingStorage(), ownerless ? [] : [{ type: "*", expiration: "1 week" }], ownerless);
      assertEquals(result, { deleted: 2, errors: 0 });
      assertEquals(await blobHashes(db), []);
      assertEquals(await listAllReports(db), retained);
    });
  });
}

for (const ownerless of [false, true]) {
  Deno.test(`pruneStorage retains metadata on ${ownerless ? "ownerless" : "expiry"} storage failure and retries`, async () => {
    await withDb(async (db) => {
      await seed(db, 1, 30 * DAY);
      if (ownerless) await db.execute("DELETE FROM owners");
      const dir = await Deno.makeTempDir();
      const storage = new LocalStorage(dir);
      const path = join(dir, `${sha(0)}.png`);
      const rules = ownerless ? [] : [{ type: "*", expiration: "1 week" }];
      try {
        // A non-empty directory reliably causes removal to fail, even as root.
        await Deno.mkdir(path);
        await Deno.writeTextFile(join(path, "child"), "bytes");
        assertEquals(await pruneStorage(db, storage, rules, ownerless), { deleted: 0, errors: 1 });
        assertEquals(await blobHashes(db), [sha(0)]);

        await Deno.remove(path, { recursive: true });
        await Deno.writeTextFile(path, "blob");
        assertEquals(await pruneStorage(db, storage, rules, ownerless), { deleted: 1, errors: 0 });
        assertEquals(await storage.has(sha(0), "png"), false);
        assertEquals(await blobHashes(db), []);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    });
  });
}

Deno.test("pruning holds parent and thumbnail leases until both records are gone", async () => {
  await withDb(async (db) => {
    await seed(db, 2, 30 * DAY);
    await insertMediaThumbnail(db, sha(0), sha(1));
    const storage = recordingStorage();
    const reads: Promise<boolean>[] = [];
    storage.remove = (hash) => {
      // Queue the same lookup a deduplicating upload makes while storage cleanup is in progress.
      reads.push(withBlobLock(db, hash, async () => Boolean(await getBlob(db, hash))));
      return Promise.resolve(true);
    };
    await pruneStorage(db, storage, [{ type: "*", expiration: "1 week" }], false);
    assertEquals(await Promise.all(reads), [false, false]);
  });
});

/** A store of two expired blobs whose second one is read while the first one is being removed, so after both were selected. */
async function withReadAfterScan(accessed: boolean, fn: (db: Client, storage: IBlobStorage, touched: () => boolean) => Promise<void>) {
  await withDb(async (db) => {
    await seed(db, 2, 30 * DAY, { accessed });
    const storage = recordingStorage();
    const remove = storage.remove;
    let read = false;
    storage.remove = (hash, ext) => {
      // The first removal runs under the lease, after the scan selected both blobs: the other one is read now.
      if (!read) {
        read = true;
        return touchBlob(db, sha(1), Math.floor(Date.now() / 1000)).then(() => remove(hash, ext));
      }
      return remove(hash, ext);
    };
    await fn(db, storage, () => read);
  });
}

for (const accessed of [true, false]) {
  Deno.test(`prune keeps a candidate ${accessed ? "last accessed" : "uploaded"} 30 days ago that is read after the scan`, async () => {
    await withReadAfterScan(accessed, async (db, storage, read) => {
      const rules: StorageRule[] = [{ type: "*", expiration: "1 week" }];
      assertEquals(await pruneStorage(db, storage, rules, false), { deleted: 1, errors: 0 });
      assertEquals(read(), true);
      assertEquals(await blobHashes(db), [sha(1)]);

      // The read is what keeps it: a later cycle, selecting it afresh, finds it recent.
      assertEquals(await pruneStorage(db, storage, rules, false), { deleted: 0, errors: 0 });
      assertEquals(await blobHashes(db), [sha(1)]);
    });
  });
}

Deno.test("prune still removes a candidate read after the scan under upload-based retention", async () => {
  await withReadAfterScan(true, async (db, storage, read) => {
    assertEquals(await pruneStorage(db, storage, [{ type: "*", expiration: "1 week", basis: "uploaded" }], false), { deleted: 2, errors: 0 });
    assertEquals(read(), true);
    assertEquals(await blobHashes(db), []);
  });
});

Deno.test("pruneStorage preserves thumbnail links on storage failure and retries missing parent files", async () => {
  await withDb(async (db) => {
    await seed(db, 2, 30 * DAY);
    await insertMediaThumbnail(db, sha(0), sha(1));
    const dir = await Deno.makeTempDir();
    const storage = new LocalStorage(dir);
    const parent = join(dir, `${sha(0)}.png`);
    const thumbnail = join(dir, `${sha(1)}.png`);
    const rules = [{ type: "*", expiration: "1 week" }];
    try {
      await Deno.writeTextFile(parent, "parent");
      await Deno.mkdir(thumbnail);
      await Deno.writeTextFile(join(thumbnail, "child"), "bytes");
      assertEquals(await pruneStorage(db, storage, rules, false), { deleted: 0, errors: 1 });
      assertEquals(await storage.has(sha(0), "png"), false);
      assertEquals(await blobHashes(db), [sha(0), sha(1)]);
      assertEquals((await getMediaThumbnailsForParent(db, sha(0))).length, 1);

      await Deno.remove(thumbnail, { recursive: true });
      await Deno.writeTextFile(thumbnail, "thumbnail");
      assertEquals(await pruneStorage(db, storage, rules, false), { deleted: 2, errors: 0 });
      assertEquals(await storage.has(sha(1), "png"), false);
      assertEquals(await blobHashes(db), []);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

Deno.test("prune skips a linked ownerless thumbnail for rule expiry and ownerless cleanup", async () => {
  await withDb(async (db) => {
    const now = Math.floor(Date.now() / 1000);

    // Fresh owned parent with an old ownerless linked thumbnail — the state the
    // DELETE guard leaves behind when a claimant removes their owners row.
    await insertBlob(db, { sha256: sha(0), size: 10, type: "image/png", uploaded: now, nip94: null }, "f".repeat(64));
    await insertBlobRecord(db, { sha256: sha(1), size: 10, type: "image/webp", uploaded: now - 30 * DAY, nip94: null });
    await insertMediaThumbnail(db, sha(0), sha(1));

    // Rule expiry skips the linked thumbnail; ownerless cleanup refuses it while the link exists.
    assertEquals(await pruneStorage(db, recordingStorage(), [{ type: "*", expiration: "1 week" }], true), { deleted: 0, errors: 0 });
    assertEquals((await getBlob(db, sha(1)))?.sha256, sha(1));

    // Once the link row is gone and no owner remains, ownerless cleanup collects it.
    await db.execute({ sql: "DELETE FROM media_thumbnails WHERE parent_sha256 = ?", args: [sha(0)] });
    await db.execute("DELETE FROM owners");
    assertEquals(await pruneStorage(db, recordingStorage(), [], true), { deleted: 2, errors: 0 });
    assertEquals(await getBlob(db, sha(1)), null);
  });
});

for (const basis of [undefined, "accessed", "uploaded"] as const) {
  Deno.test(`pruneStorage respects ${basis ?? "legacy"} basis with recent access and never-accessed blobs`, async () => {
    await withDb(async (db) => {
      await seed(db, 3, 30 * DAY, { accessed: false });
      const now = Math.floor(Date.now() / 1000);
      await db.execute({ sql: "INSERT INTO accessed (blob, timestamp) VALUES (?, ?)", args: [sha(0), now] });
      await db.execute({ sql: "UPDATE blobs SET uploaded = ? WHERE sha256 = ?", args: [now, sha(2)] });
      const storage = recordingStorage();
      const result = await pruneStorage(db, storage, [{ type: "*", expiration: "1 week", basis }], false);
      assertEquals(result, { deleted: basis === "uploaded" ? 2 : 1, errors: 0 });
      assertEquals(await blobHashes(db), basis === "uploaded" ? [sha(2)] : [sha(0), sha(2)]);
    });
  });
}

Deno.test("upload-based retention is not extended by repeat uploads from another owner", async () => {
  await withDb(async (db) => {
    await seed(db, 1, 30 * DAY);
    const original = (await getBlob(db, sha(0)))!;
    await insertBlob(db, { ...original, uploaded: Math.floor(Date.now() / 1000) }, "a".repeat(64));
    assertEquals((await getBlob(db, sha(0)))!.uploaded, original.uploaded);
    const result = await pruneStorage(db, recordingStorage(), [{ type: "*", expiration: "1 week", basis: "uploaded" }], false);
    assertEquals(result, { deleted: 1, errors: 0 });
    assertEquals(await blobHashes(db), []);
  });
});

Deno.test("access-based retention is not shortened by a dedup grant from another owner", async () => {
  await withDb(async (db) => {
    await seed(db, 1, 30 * DAY);
    const now = Math.floor(Date.now() / 1000);
    await db.execute({ sql: "UPDATE accessed SET timestamp = ?", args: [now] });
    const original = (await getBlob(db, sha(0)))!;
    await insertBlob(db, original, "a".repeat(64));
    assertEquals(await getBlobsForPrune(db, now - 7 * DAY, 1000, "accessed"), []);
    assertEquals(await pruneStorage(db, recordingStorage(), [{ type: "*", expiration: "1 week" }], false), { deleted: 0, errors: 0 });
    assertEquals(await blobHashes(db), [sha(0)]);
  });
});

Deno.test("a full re-upload still refreshes the accessed basis", async () => {
  await withDb(async (db) => {
    await seed(db, 1, 30 * DAY);
    const now = Math.floor(Date.now() / 1000);
    const original = (await getBlob(db, sha(0)))!;
    await insertBlob(db, { ...original, uploaded: now }, "a".repeat(64));
    assertEquals(await getBlobsForPrune(db, now - 7 * DAY, 1000, "accessed"), []);
    assertEquals((await getBlob(db, sha(0)))!.uploaded, original.uploaded);
  });
});

Deno.test("insertBlob never grants ownership of a linked thumbnail", async () => {
  await withDb(async (db) => {
    await seed(db, 2, HOUR);
    await insertMediaThumbnail(db, sha(0), sha(1));
    await insertBlob(db, (await getBlob(db, sha(1)))!, "a".repeat(64));
    await insertBlob(db, (await getBlob(db, sha(0)))!, "a".repeat(64));

    // The thumbnail keeps its only owner; the unlinked parent gains the new one.
    const thumbnailOwners = await db.execute({ sql: "SELECT pubkey FROM owners WHERE blob = ?", args: [sha(1)] });
    assertEquals(thumbnailOwners.rows.map((row) => row[0]), ["f".repeat(64)]);
    const parentOwners = await db.execute({ sql: "SELECT pubkey FROM owners WHERE blob = ? ORDER BY pubkey", args: [sha(0)] });
    assertEquals(parentOwners.rows.map((row) => row[0]), ["a".repeat(64), "f".repeat(64)]);
  });
});

for (const basis of ["accessed", "uploaded"] as const) {
  Deno.test(`mixed-basis rules preserve first-match ${basis} policy and advance bounded cursors`, async () => {
    await withDb(async (db) => {
      await seed(db, 3, 30 * DAY);
      await db.execute({ sql: "UPDATE accessed SET timestamp = ?", args: [Math.floor(Date.now() / 1000)] });
      await db.execute({ sql: "UPDATE blobs SET type = 'video/mp4' WHERE sha256 != ?", args: [sha(0)] });
      const rules: StorageRule[] = [
        { type: "image/*", expiration: "1 week", basis },
        { type: "*", expiration: "1 week", basis: basis === "accessed" ? "uploaded" : "accessed" },
      ];
      const state = createPruneState();
      const storage = recordingStorage();
      for (let cycle = 0; cycle < 4; cycle++) {
        const result = await pruneStorage(db, storage, rules, false, 1, state);
        assertEquals(result.errors, 0);
        assertEquals(result.deleted <= 1, true);
      }
      assertEquals(await blobHashes(db), basis === "accessed" ? [sha(0)] : [sha(1), sha(2)]);
    });
  });
}

Deno.test("prune metrics count logical deleted bytes for expiry and ownerless cleanup", async () => {
  await withDb(async (db) => {
    await seed(db, 2, 30 * DAY);
    const metrics = new OperationMetrics();
    const result = await pruneStorage(db, recordingStorage(), [{ type: "*", expiration: "1 day" }], false, 1, createPruneState(), metrics);
    assertEquals(result.deleted, 1);
    await db.execute("DELETE FROM owners");
    const ownerless = await pruneStorage(db, recordingStorage(), [], true, 10, createPruneState(), metrics);
    assertEquals(ownerless.deleted, 1);
    assertEquals(metrics.render().includes("blossom_prune_deleted_bytes_total 20"), true);
  });
});

function sha(n: number): string {
  return n.toString(16).padStart(64, "0");
}

/** Storage double: records what the prune engine asked it to delete. */
function recordingStorage(): IBlobStorage & { removed: string[] } {
  const removed: string[] = [];
  return {
    removed,
    setup: () => Promise.resolve(),
    remove: (sha256: string) => {
      removed.push(sha256);
      return Promise.resolve();
    },
    read: () => Promise.resolve(null),
    has: () => Promise.resolve(false),
    write: () => Promise.resolve(),
    commitFile: () => Promise.resolve(),
  } as unknown as IBlobStorage & { removed: string[] };
}

/**
 * A store of `count` blobs, all uploaded and accessed `ageSeconds` ago.
 * Every blob has one owner, mirroring a real server.
 */
async function seed(
  db: Client,
  count: number,
  ageSeconds: number,
  opts: { accessed?: boolean } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  const t = now - ageSeconds;
  const accessed = opts.accessed ?? true;

  for (let i = 0; i < count; i++) {
    await db.execute({
      sql: "INSERT INTO blobs (sha256, size, type, uploaded) VALUES (?, ?, ?, ?)",
      args: [sha(i), 10, "image/png", t],
    });
    await db.execute({
      sql: "INSERT INTO owners (blob, pubkey) VALUES (?, ?)",
      args: [sha(i), "f".repeat(64)],
    });
    if (accessed) {
      await db.execute({
        sql: "INSERT INTO accessed (blob, timestamp) VALUES (?, ?)",
        args: [sha(i), t],
      });
    }
  }
}

async function withDb(fn: (db: Client) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  let db: Client | undefined;
  try {
    db = await initDb({ path: join(dir, "prune.db") });
    await fn(db);
  } finally {
    db?.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

async function blobHashes(db: Client): Promise<string[]> {
  const rs = await db.execute("SELECT sha256 FROM blobs ORDER BY sha256");
  return rs.rows.map((row) => row[0] as string);
}

Deno.test("getBlobsForPrune returns nothing when nothing has expired", async () => {
  await withDb(async (db) => {
    await seed(db, 50, HOUR);

    // Expiry window far longer than anything in the store: the correct answer
    // is zero rows. Before the cutoff was pushed into SQL this returned every
    // blob, and the caller discarded them all — the cost of a prune cycle grew
    // with the size of the store rather than with what was actually expiring.
    const cutoff = Math.floor(Date.now() / 1000) - 365 * DAY;
    const rows = await getBlobsForPrune(db, cutoff, 1000, "accessed");

    assertEquals(rows.length, 0);
  });
});

Deno.test("getBlobsForPrune caps its result at the batch size", async () => {
  await withDb(async (db) => {
    await seed(db, 50, 30 * DAY);

    const cutoff = Math.floor(Date.now() / 1000);
    const rows = await getBlobsForPrune(db, cutoff, 10, "accessed");

    assertEquals(rows.length, 10);
  });
});

Deno.test("getBlobsForPrune falls back to upload time when never accessed", async () => {
  await withDb(async (db) => {
    await seed(db, 5, 30 * DAY, { accessed: false });

    const now = Math.floor(Date.now() / 1000);
    assertEquals(
      (await getBlobsForPrune(db, now - 60 * DAY, 1000, "uploaded")).length,
      0,
    );

    const expired = await getBlobsForPrune(db, now, 1000, "uploaded");
    assertEquals(expired.length, 5);
    // Reported as never accessed, so the caller's own guard uses `uploaded`.
    assertEquals(expired.every((r) => r.accessed === null), true);
  });
});

Deno.test("getBlobsForPrune returns one row per blob, not one per owner", async () => {
  await withDb(async (db) => {
    await seed(db, 3, 30 * DAY);
    const pubkeys = ["a".repeat(64), "b".repeat(64)];
    for (const sha256 of [sha(0), sha(1), sha(2)]) {
      for (const pubkey of pubkeys) {
        await db.execute({
          sql: "INSERT INTO owners (blob, pubkey) VALUES (?, ?)",
          args: [sha256, pubkey],
        });
      }
    }

    // Both pubkeys own all three blobs. Joining owners would yield six rows and
    // burn six of the caller's batch slots on three blobs.
    const rows = await getBlobsForPrune(db, Math.floor(Date.now() / 1000), 1000, "accessed");

    assertEquals(rows.length, 3);
    assertEquals(new Set(rows.map((r) => r.sha256)).size, 3);
    assertEquals(rows.every((row) => pubkeys.every((pubkey) => row.owners.includes(pubkey))), true);
  });
});

Deno.test("pruneStorage deletes nothing under a long expiry window", async () => {
  await withDb(async (db) => {
    await seed(db, 25, HOUR);
    const storage = recordingStorage();

    const result = await pruneStorage(
      db,
      storage,
      [{ type: "*", expiration: "100 years" }],
      false,
    );

    assertEquals(result, { deleted: 0, errors: 0 });
    assertEquals(storage.removed.length, 0);
    const left = await db.execute("SELECT count(*) FROM blobs");
    assertEquals(Number(left.rows[0][0]), 25);
  });
});

Deno.test("pruneStorage deletes expired blobs, bounded by batch size", async () => {
  await withDb(async (db) => {
    await seed(db, 25, 30 * DAY);
    const storage = recordingStorage();

    const result = await pruneStorage(
      db,
      storage,
      [{ type: "*", expiration: "7 days" }],
      false,
      10,
    );

    assertEquals(result.deleted, 10);
    assertEquals(result.errors, 0);
    assertEquals(storage.removed.length, 10);

    // The remainder is not lost, just deferred to the next cycle.
    const left = await db.execute("SELECT count(*) FROM blobs");
    assertEquals(Number(left.rows[0][0]), 15);
  });
});

Deno.test("getOwnerlessBlobCandidates bounds examined rows", async () => {
  await withDb(async (db) => {
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 20; i++) {
      await db.execute({
        sql: "INSERT INTO blobs (sha256, size, type, uploaded) VALUES (?, ?, ?, ?)",
        args: [sha(i), 10, "image/png", now],
      });
    }

    assertEquals((await getOwnerlessBlobCandidates(db, 5)).length, 5);
    assertEquals((await getOwnerlessBlobCandidates(db, 1000)).length, 20);
  });
});

Deno.test("pruneStorage preserves first-match retention semantics", async () => {
  await withDb(async (db) => {
    await seed(db, 1, 14 * DAY);
    const storage = recordingStorage();

    const result = await pruneStorage(
      db,
      storage,
      [
        { type: "image/*", expiration: "1 month" },
        { type: "*", expiration: "1 week" },
      ],
      false,
      10,
      createPruneState(),
    );

    assertEquals(result, { deleted: 0, errors: 0 });
    assertEquals(Number((await db.execute("SELECT COUNT(*) FROM blobs")).rows[0][0]), 1);
  });
});

Deno.test("pruneStorage preserves first-match pubkey retention semantics", async () => {
  await withDb(async (db) => {
    await seed(db, 1, 14 * DAY);
    await db.execute({
      sql: "INSERT INTO owners (blob, pubkey) VALUES (?, ?)",
      args: [sha(0), "a".repeat(64)],
    });
    const storage = recordingStorage();

    const result = await pruneStorage(
      db,
      storage,
      [
        { type: "*", expiration: "1 month", pubkeys: ["a".repeat(64)] },
        { type: "*", expiration: "1 week" },
      ],
      false,
      10,
      createPruneState(),
    );

    assertEquals(result, { deleted: 0, errors: 0 });
    assertEquals(Number((await db.execute("SELECT COUNT(*) FROM blobs")).rows[0][0]), 1);
  });
});

Deno.test("pruneStorage: a nip05 rule with an empty fetched list governs nobody", async () => {
  await withDb(async (db) => {
    // Owner is "f"*64 (see seed). The nip05 rule has not fetched anything yet,
    // so it must not claim the blob; the short unscoped rule governs and deletes it.
    await seed(db, 1, 14 * DAY);
    const storage = recordingStorage();

    const result = await pruneStorage(
      db,
      storage,
      [
        { type: "*", expiration: "1 month", pubkeys: [], nip05Domains: ["example.org"] },
        { type: "*", expiration: "1 week" },
      ],
      false,
      10,
      createPruneState(),
    );

    assertEquals(result, { deleted: 1, errors: 0 });
    assertEquals(storage.removed, [sha(0)]);
  });
});

Deno.test("pruneStorage: a populated nip05 rule governs its members like a static pubkey rule", async () => {
  await withDb(async (db) => {
    await seed(db, 1, 14 * DAY);
    const storage = recordingStorage();

    const result = await pruneStorage(
      db,
      storage,
      [
        { type: "*", expiration: "1 month", pubkeys: ["f".repeat(64)], nip05Domains: ["example.org"] },
        { type: "*", expiration: "1 week" },
      ],
      false,
      10,
      createPruneState(),
    );

    assertEquals(result, { deleted: 0, errors: 0 });
    assertEquals(storage.removed, []);
  });
});

Deno.test("pruneStorage advances past candidates governed by earlier rules", async () => {
  await withDb(async (db) => {
    await seed(db, 2, 14 * DAY);
    await db.execute({
      sql: "UPDATE blobs SET type = ? WHERE sha256 = ?",
      args: ["video/mp4", sha(1)],
    });
    const storage = recordingStorage();
    const state = createPruneState();
    const rules = [
      { type: "image/*", expiration: "1 month" },
      { type: "*", expiration: "1 week" },
    ];

    assertEquals((await pruneStorage(db, storage, rules, false, 1, state)).deleted, 0);
    assertEquals((await pruneStorage(db, storage, rules, false, 1, state)).deleted, 0);
    assertEquals((await pruneStorage(db, storage, rules, false, 1, state)).deleted, 1);
    assertEquals(await blobHashes(db), [sha(0)]);
  });
});

Deno.test("pruneStorage advances past deletion failures", async () => {
  await withDb(async (db) => {
    await seed(db, 2, 30 * DAY);
    await db.execute(`
      CREATE TRIGGER reject_first_prune
      BEFORE DELETE ON blobs
      WHEN OLD.sha256 = '${sha(0)}'
      BEGIN
        SELECT RAISE(ABORT, 'simulated delete failure');
      END
    `);
    const storage = recordingStorage();
    const state = createPruneState();
    const rules = [{ type: "*", expiration: "1 week" }];

    const first = await pruneStorage(db, storage, rules, false, 1, state);
    const second = await pruneStorage(db, storage, rules, false, 1, state);
    const third = await pruneStorage(db, storage, rules, false, 1, state);

    assertEquals(first, { deleted: 0, errors: 1 });
    assertEquals(second, { deleted: 0, errors: 0 });
    assertEquals(third, { deleted: 1, errors: 0 });
    assertEquals(await blobHashes(db), [sha(0)]);
  });
});

Deno.test("pruneStorage advances past deletion failures for never-accessed blobs", async () => {
  await withDb(async (db) => {
    await seed(db, 2, 30 * DAY, { accessed: false });
    await db.execute(`
      CREATE TRIGGER reject_first_uploaded_prune
      BEFORE DELETE ON blobs
      WHEN OLD.sha256 = '${sha(0)}'
      BEGIN
        SELECT RAISE(ABORT, 'simulated delete failure');
      END
    `);
    const storage = recordingStorage();
    const state = createPruneState();
    const rules = [{ type: "*", expiration: "1 week" }];

    const first = await pruneStorage(db, storage, rules, false, 1, state);
    const second = await pruneStorage(db, storage, rules, false, 1, state);

    assertEquals(first, { deleted: 0, errors: 1 });
    assertEquals(second, { deleted: 1, errors: 0 });
    assertEquals(await blobHashes(db), [sha(0)]);
  });
});

Deno.test("ownerless cleanup advances through bounded candidate pages", async () => {
  await withDb(async (db) => {
    await seed(db, 3, HOUR);
    await db.execute({
      sql: "DELETE FROM owners WHERE blob = ?",
      args: [sha(2)],
    });
    const storage = recordingStorage();
    const state = createPruneState();

    assertEquals((await pruneStorage(db, storage, [], true, 2, state)).deleted, 0);
    assertEquals((await pruneStorage(db, storage, [], true, 2, state)).deleted, 1);
    assertEquals(await blobHashes(db), [sha(0), sha(1)]);
  });
});

Deno.test("ownerless cleanup advances past deletion failures", async () => {
  await withDb(async (db) => {
    await seed(db, 2, HOUR);
    await db.execute("DELETE FROM owners");
    await db.execute(`
      CREATE TRIGGER reject_first_ownerless_prune
      BEFORE DELETE ON blobs
      WHEN OLD.sha256 = '${sha(0)}'
      BEGIN
        SELECT RAISE(ABORT, 'simulated delete failure');
      END
    `);
    const storage = recordingStorage();
    const state = createPruneState();

    const first = await pruneStorage(db, storage, [], true, 1, state);
    const second = await pruneStorage(db, storage, [], true, 1, state);

    assertEquals(first, { deleted: 0, errors: 1 });
    assertEquals(second, { deleted: 1, errors: 0 });
    assertEquals(await blobHashes(db), [sha(0)]);
  });
});
