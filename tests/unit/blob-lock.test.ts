import { assertEquals, assertRejects } from "@std/assert";
import type { Client } from "@libsql/client";
import { withBlobLock, withBlobLocks } from "../../src/storage/blob-lock.ts";

const hash = "a".repeat(64);
const thumb = "b".repeat(64);
const deferred = () => Promise.withResolvers<void>();

Deno.test("blob leases serialize the same Client/hash, release on errors, and isolate other hashes/Clients", async () => {
  const db = {} as Client;
  const other = {} as Client;
  const release = deferred();
  const entered = deferred();
  const events: string[] = [];
  const first = withBlobLock(db, hash, async () => {
    entered.resolve();
    await release.promise;
    events.push("first");
  });
  await entered.promise;
  const second = withBlobLock(db, hash, () => {
    events.push("second");
    return Promise.resolve();
  });
  await withBlobLock(db, thumb, () => Promise.resolve(events.push("other hash")));
  await withBlobLock(other, hash, () => Promise.resolve(events.push("other Client")));
  assertEquals(events, ["other hash", "other Client"]);
  release.resolve();
  await Promise.all([first, second]);
  assertEquals(events, ["other hash", "other Client", "first", "second"]);
  await assertRejects(() => withBlobLock(db, hash, () => Promise.reject(new Error("expected"))), Error, "expected");
  await withBlobLock(db, hash, () => Promise.resolve());
  await Promise.all([
    withBlobLocks(db, [hash, thumb, hash], () => Promise.resolve()),
    withBlobLocks(db, [thumb, hash], () => Promise.resolve()),
  ]);
});
