import type { Client } from "@libsql/client";
import { type BlobRecord, getMediaThumbnailsForParent } from "../db/blobs.ts";
import { withBlobLocks } from "./blob-lock.ts";

/**
 * Leases for removing a blob together with the thumbnails linked to it.
 *
 * DELETE and prune hold the parent's lease and one per linked thumbnail from before they re-read
 * the row until the last record is gone, so an upload, a dedup grant or a thumbnail link for any of
 * those hashes waits instead of finding a row whose file is being removed. These are the main-thread
 * leases of blob-lock.ts, in-memory and per Client, not a cross-process lock. `action` runs inside
 * them and must not reacquire a held hash.
 */

/** A link may change while waiting. Retry in sorted order if a new thumbnail needs a lease. */
export async function withBlobDeletionLocks<T>(db: Client, hash: string, action: (thumbnails: BlobRecord[]) => Promise<T>): Promise<T> {
  const hashes = new Set([hash]);
  while (true) {
    const result = await withBlobLocks(db, hashes, async () => {
      const thumbnails = await getMediaThumbnailsForParent(db, hash);
      if (thumbnails.some((thumbnail) => !hashes.has(thumbnail.sha256))) {
        for (const thumbnail of thumbnails) hashes.add(thumbnail.sha256);
        return null;
      }
      return { value: await action(thumbnails) };
    });
    if (result) return result.value;
  }
}
