import type { Client } from "@libsql/client";

// Main-thread lifecycle leases, shared by every runtime using this Client.
// Not a cross-process/database lock. Actions must not reacquire a held hash.
const clients = new WeakMap<Client, Map<string, Promise<void>>>();

export async function withBlobLock<T>(db: Client, hash: string, action: () => Promise<T>): Promise<T> {
  let locks = clients.get(db);
  if (!locks) clients.set(db, locks = new Map());
  const previous = locks.get(hash) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  locks.set(hash, held);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (locks.get(hash) === held) locks.delete(hash);
  }
}

/** Acquire related blobs in a stable order; never nest this inside a blob lease. */
export function withBlobLocks<T>(db: Client, hashes: Iterable<string>, action: () => Promise<T>): Promise<T> {
  const ordered = [...new Set(hashes)].sort();
  const acquire = (index: number): Promise<T> => index === ordered.length ? action() : withBlobLock(db, ordered[index], () => acquire(index + 1));
  return acquire(0);
}
