import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { type Client, createClient } from "@libsql/client";
import { runMigrations } from "../../src/db/client.ts";
import { insertBlob, insertBlobRecord, insertMediaDerivative, insertMediaThumbnail, listBlobsByPubkey } from "../../src/db/blobs.ts";
import { insertReport, listAllReports } from "../../src/db/reports.ts";
import { dismissReport } from "../../src/db/admin.ts";
import type { SkippedBlobRecord } from "../../src/db/moderation/bans.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { ModerationInputError, ModerationService } from "../../src/moderation/service.ts";
import { BanPubkeyBodySchema } from "../../src/admin/contracts/moderation.ts";
import { pruneStorage } from "../../src/prune/prune.ts";

const P1 = "1".repeat(64);
const P2 = "2".repeat(64);
const P3 = "3".repeat(64);

const h = (n: number) => n.toString(16).padStart(64, "0");

const byHash = (rows: readonly SkippedBlobRecord[]) => [...rows].sort((a, b) => a.sha256.localeCompare(b.sha256));

interface Ctx {
  db: Client;
  storage: LocalStorage;
  dir: string;
  service: ModerationService;
}

async function withService(fn: (ctx: Ctx) => Promise<void>) {
  const db = createClient({ url: ":memory:" });
  await runMigrations(db);
  const dir = await Deno.makeTempDir({ prefix: "blossom-moderation-" });
  const storage = new LocalStorage(dir);
  await storage.setup();
  const service = new ModerationService(db, storage);
  try {
    await service.init();
    await fn({ db, storage, dir, service });
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
}

async function store(ctx: Ctx, sha256: string, owners: string[]) {
  const record = { sha256, size: 4, type: "image/png", uploaded: 1000, nip94: null };
  if (owners.length === 0) await insertBlobRecord(ctx.db, record);
  for (const owner of owners) await insertBlob(ctx.db, record, owner);
  await Deno.writeTextFile(join(ctx.dir, `${sha256}.png`), "blob");
}

async function exists(ctx: Ctx, sha256: string): Promise<{ row: boolean; file: boolean }> {
  const rs = await ctx.db.execute({ sql: "SELECT 1 FROM blobs WHERE sha256 = ?", args: [sha256] });
  return { row: rs.rows.length > 0, file: await ctx.storage.has(sha256, "png") };
}

const page = { page: 1, pageSize: 50 };

Deno.test("pubkey ban API defaults to ban uniquely owned content and validates both controls", () => {
  const parsed = BanPubkeyBodySchema.parse({ pubkey: P1 });
  assertEquals([parsed.content, parsed.scope], ["ban", "unique"]);
  assertEquals(BanPubkeyBodySchema.safeParse({ pubkey: P1, content: "nope" }).success, false);
  assertEquals(BanPubkeyBodySchema.safeParse({ pubkey: P1, scope: "nope" }).success, false);
});

for (const content of ["keep", "ban", "remove"] as const) {
  for (const scope of ["unique", "all"] as const) {
    Deno.test(`pubkey ban content=${content} scope=${scope} preserves out-of-scope content and reports`, async () => {
      await withService(async (ctx) => {
        await store(ctx, h(1), [P1]);
        await store(ctx, h(2), [P1, P2]);
        await store(ctx, h(3), [P2]);
        await store(ctx, h(4), []);
        await insertMediaThumbnail(ctx.db, h(1), h(4));
        await insertReport(ctx.db, { event_id: h(100), reporter: P2, blob: h(1), type: "spam", content: "Evidence", created: 1 });
        const reports = await listAllReports(ctx.db);
        const result = await ctx.service.banPubkey({ pubkey: P1, content, scope });
        const affected = content === "keep" ? [] : scope === "all" ? [h(1), h(2), h(4)] : [h(1), h(4)];
        assertEquals(result.banned.sort(), content === "ban" ? affected : []);
        assertEquals(result.deleted.sort(), content === "remove" ? affected : []);
        for (const hash of [h(1), h(2), h(3), h(4)]) {
          const kept = content !== "remove" || !affected.includes(hash);
          assertEquals(await exists(ctx, hash), { row: kept, file: kept });
          assertEquals(await ctx.service.isHashBanned(hash), content === "ban" && affected.includes(hash));
        }
        assertEquals(await listAllReports(ctx.db), reports);
        if (content !== "remove") {
          assertEquals(Number((await ctx.db.execute("SELECT COUNT(*) FROM owners")).rows[0][0]), 4);
        }
      });
    });
  }
}

Deno.test("default user ban retains unique blobs and thumbnails through prune and restart until cleanup", async () => {
  await withService(async (ctx) => {
    await store(ctx, h(1), [P1]);
    await store(ctx, h(2), [P1, P2]);
    await store(ctx, h(3), []);
    await insertMediaThumbnail(ctx.db, h(1), h(3));
    const result = await ctx.service.banPubkey({ pubkey: P1 });
    assertEquals(result.banned.sort(), [h(1), h(3)]);
    assertEquals((await listBlobsByPubkey(ctx.db, P1, { limit: 1 })).map((blob) => blob.sha256), [h(2)]);
    assertEquals((await ctx.service.getBannedBlob(h(1)))?.category, "other");
    const fresh = new ModerationService(ctx.db, ctx.storage);
    await fresh.init();
    assert(await fresh.isHashBanned(h(1)));
    await fresh.unbanPubkey(P1);
    assert(await fresh.isHashBanned(h(1)), "unbanning the user must not lift hash bans");
    await ctx.db.execute("DELETE FROM owners");
    await pruneStorage(ctx.db, ctx.storage, [{ type: "*", expiration: "1 day" }], true);
    assertEquals(await exists(ctx, h(1)), { row: true, file: true });
    assertEquals(await exists(ctx, h(3)), { row: true, file: true });
    assertEquals(await fresh.cleanupBannedContent(), 2);
    assertEquals(await fresh.cleanupBannedContent(), 0);
    assert(await fresh.isHashBanned(h(1)), "cleanup must preserve bans");
    assertEquals(await exists(ctx, h(1)), { row: false, file: false });
    assertEquals((await fresh.listBannedBlobs(page)).items.every((item) => !item.stored), true);
  });
});

Deno.test("banned file cleanup preserves metadata on storage failures and retains reports", async () => {
  await withService(async (ctx) => {
    await store(ctx, h(1), [P1]);
    await insertReport(ctx.db, { event_id: h(100), reporter: P2, blob: h(1), type: "spam", content: "", created: 1 });
    const reports = await listAllReports(ctx.db);
    await ctx.service.banBlob({ sha256: h(1), category: "spam" });
    const original = ctx.storage.remove.bind(ctx.storage);
    ctx.storage.remove = () => Promise.reject(new Error("storage unavailable"));
    await assertRejects(() => ctx.service.deleteBannedContent(h(1)), Error, "storage unavailable");
    assertEquals(await exists(ctx, h(1)), { row: true, file: true });
    ctx.storage.remove = original;
    assert(await ctx.service.deleteBannedContent(h(1)));
    assertEquals(await exists(ctx, h(1)), { row: false, file: false });
    assert(await ctx.service.isHashBanned(h(1)));
    assertEquals(await listAllReports(ctx.db), reports);
    assertEquals(await ctx.service.deleteBannedContent(h(2)), false);
  });
});

Deno.test("pubkey ban with keep leaves content and persists across init", async () => {
  await withService(async (ctx) => {
    await store(ctx, h(1), [P1]);
    const result = await ctx.service.banPubkey({ pubkey: P1, reason: "spam", note: " noisy ", content: "keep" });
    assertEquals(result, { pubkey: P1, removedOwnership: 0, deleted: [], banned: [], skipped: [], skippedCount: 0 });
    assert(ctx.service.isPubkeyBanned(P1));
    assertEquals(await exists(ctx, h(1)), { row: true, file: true });
    assertEquals((await ctx.service.getBannedPubkey(P1))?.note, "noisy");

    const fresh = new ModerationService(ctx.db, ctx.storage);
    await fresh.init();
    assert(fresh.isPubkeyBanned(P1));

    assertEquals((await ctx.service.listBannedPubkeys(page)).total, 1);
    assert(await ctx.service.unbanPubkey(P1));
    assert(!ctx.service.isPubkeyBanned(P1));
    await assertRejects(() => ctx.service.banPubkey({ pubkey: "nope" }), ModerationInputError);
  });
});

Deno.test("pubkey ban with remove deletes only uniquely owned content by default", async () => {
  await withService(async (ctx) => {
    await store(ctx, h(1), [P1]);
    await store(ctx, h(2), [P1, P2]);
    await store(ctx, h(3), []);
    await insertMediaThumbnail(ctx.db, h(1), h(3));
    const result = await ctx.service.banPubkey({ pubkey: P1, content: "remove" });
    assertEquals(result.removedOwnership, 0);
    assertEquals(result.deleted.sort(), [h(1), h(3)]);
    assertEquals(await exists(ctx, h(1)), { row: false, file: false });
    assertEquals(await exists(ctx, h(3)), { row: false, file: false });
    assertEquals(await exists(ctx, h(2)), { row: true, file: true });
    const owners = (await ctx.db.execute({ sql: "SELECT pubkey FROM owners WHERE blob = ?", args: [h(2)] })).rows.map((r) => r[0]);
    assertEquals(owners, [P1, P2]);
  });
});

/**
 * One thumbnail per parent. P1 owns h(1), h(2), h(7) and h(20); P2 shares h(2) and owns h(9) and
 * h(21); P3 owns h(5).
 */
async function storeSharedContent(ctx: Ctx) {
  // h(4) is the ownerless thumbnail of h(1).
  await store(ctx, h(1), [P1]);
  await store(ctx, h(4), []);
  await insertMediaThumbnail(ctx.db, h(1), h(4));
  // h(5) is the thumbnail of the shared h(2), and P3 owns it directly.
  await store(ctx, h(2), [P1, P2]);
  await store(ctx, h(5), [P3]);
  await insertMediaThumbnail(ctx.db, h(2), h(5));
  // h(8) is the thumbnail of h(7) and also serves h(9), which P1 does not own.
  await store(ctx, h(7), [P1]);
  await store(ctx, h(8), []);
  await insertMediaThumbnail(ctx.db, h(7), h(8));
  await store(ctx, h(9), [P2]);
  await insertMediaThumbnail(ctx.db, h(9), h(8));
  // h(20) is owned by P1 and is the thumbnail of h(21), which P2 owns.
  await store(ctx, h(20), [P1]);
  await store(ctx, h(21), [P2]);
  await insertMediaThumbnail(ctx.db, h(21), h(20));
}

for (const content of ["ban", "remove"] as const) {
  Deno.test(`pubkey ban with ${content} reports what unique leaves available, with owners`, async () => {
    await withService(async (ctx) => {
      await storeSharedContent(ctx);
      const result = await ctx.service.banPubkey({ pubkey: P1, content });
      assertEquals((content === "remove" ? result.deleted : result.banned).sort(), [h(1), h(4), h(7)]);
      assertEquals(result.skippedCount, 3);
      assertEquals(byHash(result.skipped), [
        { sha256: h(2), owners: [P1, P2], thumbnailOf: null, owned: true },
        { sha256: h(8), owners: [], thumbnailOf: h(7), owned: false },
        { sha256: h(20), owners: [P1], thumbnailOf: h(21), owned: true },
      ]);
      // Skipped blobs stay stored, served, and owned; the ban does not reach them.
      for (const hash of [h(2), h(5), h(8), h(9), h(20), h(21)]) {
        assertEquals(await exists(ctx, hash), { row: true, file: true }, hash);
        assertEquals(await ctx.service.isHashBanned(hash), false, hash);
      }
      const owners = (await ctx.db.execute({ sql: "SELECT pubkey FROM owners WHERE blob = ?", args: [h(2)] })).rows.map((r) => r[0]);
      assertEquals(owners, [P1, P2]);
    });
  });

  Deno.test(`pubkey ban with ${content} and scope all reports only thumbnails owned by others`, async () => {
    await withService(async (ctx) => {
      await storeSharedContent(ctx);
      const result = await ctx.service.banPubkey({ pubkey: P1, content, scope: "all" });
      // Shared blobs follow; so does h(20), which P1 owns as a blob although it is h(21)'s thumbnail.
      assertEquals((content === "remove" ? result.deleted : result.banned).sort(), [h(1), h(2), h(4), h(7), h(20)]);
      // A thumbnail owned by another key, or serving an unaffected parent, stays available under every scope.
      assertEquals(result.skippedCount, 2);
      assertEquals(byHash(result.skipped), [
        { sha256: h(5), owners: [P3], thumbnailOf: h(2), owned: false },
        { sha256: h(8), owners: [], thumbnailOf: h(7), owned: false },
      ]);
      for (const hash of [h(5), h(8), h(9), h(21)]) {
        assertEquals(await exists(ctx, hash), { row: true, file: true }, hash);
        assertEquals(await ctx.service.isHashBanned(hash), false, hash);
      }
      assertEquals(await exists(ctx, h(20)), { row: content === "ban", file: content === "ban" });
    });
  });
}

Deno.test("skipped list is capped and the count is exact", async () => {
  await withService(async (ctx) => {
    for (let i = 1; i <= 505; i++) await store(ctx, h(i), [P1, P2]);
    const result = await ctx.service.banPubkey({ pubkey: P1, content: "remove" });
    assertEquals(result.deleted, []);
    assertEquals(result.skipped.length, 500);
    assertEquals(new Set(result.skipped.map((row) => row.sha256)).size, 500);
    assertEquals(result.skippedCount, 505);
    assertEquals(Number((await ctx.db.execute("SELECT COUNT(*) FROM blobs")).rows[0][0]), 505);
  });
});

Deno.test("blob ban cascades to original, derivative, and thumbnails, and retains reports", async () => {
  await withService(async (ctx) => {
    const [original, optimized, thumb] = [h(10), h(11), h(12)];
    await store(ctx, optimized, [P1]);
    await store(ctx, thumb, []);
    await insertMediaDerivative(ctx.db, original, optimized);
    await insertMediaThumbnail(ctx.db, optimized, thumb);
    await insertReport(ctx.db, { event_id: "e".repeat(64), reporter: P2, blob: optimized, type: "illegal", content: "", created: 1 });
    await insertReport(ctx.db, { event_id: "f".repeat(64), reporter: P2, blob: thumb, type: "illegal", content: "", created: 2 });
    await dismissReport(ctx.db, (await listAllReports(ctx.db))[0].id);
    const reports = await listAllReports(ctx.db);

    const result = await ctx.service.banBlob({ sha256: optimized, category: "illegal", note: "csam report" });
    assertEquals(result.banned.sort(), [original, optimized, thumb].sort());
    assertEquals(result.deleted, []);
    assertEquals(result.reportsResolved, 0);
    assertEquals(await listAllReports(ctx.db), reports);
    assertEquals(await exists(ctx, optimized), { row: true, file: true });
    assertEquals(await exists(ctx, thumb), { row: true, file: true });

    for (const hash of [original, optimized, thumb]) {
      assert(await ctx.service.isHashBanned(hash));
      const ban = await ctx.service.getBannedBlob(hash);
      assertEquals([ban?.category, ban?.note], ["illegal", "csam report"]);
    }
    assert(!(await ctx.service.isHashBanned(h(13))));

    // Re-banning updates the category and keeps the note unless a new one is given.
    await ctx.service.banBlob({ sha256: original, category: "malware" });
    const reban = await ctx.service.getBannedBlob(original);
    assertEquals([reban?.category, reban?.note], ["malware", "csam report"]);
    assertEquals((await ctx.service.listBannedBlobs({ ...page, category: "malware" })).items.map((b) => b.sha256).sort(), [original, optimized, thumb].sort());
    assertEquals((await ctx.service.listBannedBlobs({ ...page, q: "csam" })).total, 3);

    assert(await ctx.service.unbanBlob(optimized));
    assert(!(await ctx.service.unbanBlob(optimized)));
    assert(!(await ctx.service.isHashBanned(optimized)));
    assertEquals((await ctx.service.listBannedBlobs(page)).total, 2);
    await assertRejects(() => ctx.service.banBlob({ sha256: h(1), category: "bogus" as "spam" }), ModerationInputError);
  });
});

for (const content of ["ban", "remove"] as const) {
  Deno.test(`pubkey ban with ${content} preserves thumbnails still used by another stored blob or owner`, async () => {
    await withService(async (ctx) => {
      // One thumbnail per parent. P1 owns X, Z, W; P2 owns Y and V.
      const [parentX, parentY, parentZ, parentW, parentV] = [h(80), h(81), h(82), h(83), h(84)];
      const [sharedThumb, ownThumb, ownedThumb, vThumb] = [h(85), h(86), h(87), h(88)];
      for (const parent of [parentX, parentZ, parentW]) await store(ctx, parent, [P1]);
      for (const parent of [parentY, parentV]) await store(ctx, parent, [P2]);
      await store(ctx, sharedThumb, []);
      await store(ctx, ownThumb, []);
      await store(ctx, ownedThumb, [P2]);
      // P1 also uploaded the bytes of V's thumbnail directly: not an orphan while V uses it.
      await store(ctx, vThumb, [P1]);
      await insertMediaThumbnail(ctx.db, parentX, sharedThumb);
      await insertMediaThumbnail(ctx.db, parentY, sharedThumb);
      await insertMediaThumbnail(ctx.db, parentZ, ownThumb);
      await insertMediaThumbnail(ctx.db, parentW, ownedThumb);
      await insertMediaThumbnail(ctx.db, parentV, vThumb);

      const result = await ctx.service.banPubkey({ pubkey: P1, content });
      assertEquals((content === "remove" ? result.deleted : result.banned).sort(), [parentX, parentZ, parentW, ownThumb].sort());
      for (const kept of [sharedThumb, ownedThumb, vThumb, parentY, parentV]) assertEquals(await exists(ctx, kept), { row: true, file: true });
      for (const kept of [sharedThumb, ownedThumb, vThumb, parentY, parentV]) assertEquals(await ctx.service.isHashBanned(kept), false);
      assertEquals(await exists(ctx, ownThumb), { row: content === "ban", file: content === "ban" });
    });
  });
}

Deno.test("pruning an unbanned parent retains its independently banned thumbnail", async () => {
  await withService(async (ctx) => {
    await store(ctx, h(1), [P1]);
    await store(ctx, h(2), []);
    await insertMediaThumbnail(ctx.db, h(1), h(2));
    await ctx.service.banBlob({ sha256: h(2), category: "spam" });
    await pruneStorage(ctx.db, ctx.storage, [{ type: "*", expiration: "1 day" }], true);
    assertEquals(await exists(ctx, h(1)), { row: false, file: false });
    assertEquals(await exists(ctx, h(2)), { row: true, file: true });
  });
});
