import type { Client } from "@libsql/client";
import type { Nip94Tag } from "../utils/nip94.ts";

export interface BlobStats {
  blobCount: number;
  totalSize: number;
  dailyUploads: number;
}

export interface BlobRecord {
  sha256: string;
  size: number;
  type: string | null;
  uploaded: number;
  /** Additional persisted NIP-94 metadata tags, or null when none are known. */
  nip94: Nip94Tag[] | null;
}

function parseNip94(value: unknown): Nip94Tag[] | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const tags = JSON.parse(value) as unknown;
    if (!Array.isArray(tags)) return null;
    const valid = tags.filter((tag): tag is Nip94Tag =>
      Array.isArray(tag) && tag.length >= 2 &&
      tag.every((part) => typeof part === "string")
    );
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

function serializeNip94(tags: Nip94Tag[] | null): string | null {
  return tags && tags.length > 0 ? JSON.stringify(tags) : null;
}

export async function getBlob(
  db: Client,
  sha256: string,
): Promise<BlobRecord | null> {
  const rs = await db.execute({
    sql: "SELECT sha256, size, type, uploaded, nip94 FROM blobs WHERE sha256 = ?",
    args: [sha256],
  });
  const row = rs.rows[0];
  if (!row) return null;
  return {
    sha256: row[0] as string,
    size: row[1] as number,
    type: row[2] as string | null,
    uploaded: row[3] as number,
    nip94: parseNip94(row[4]),
  };
}

export async function hasBlob(db: Client, sha256: string): Promise<boolean> {
  const rs = await db.execute({
    sql: "SELECT 1 FROM blobs WHERE sha256 = ? LIMIT 1",
    args: [sha256],
  });
  return rs.rows.length > 0;
}

/**
 * Insert blob metadata (ignored if it exists) and grant ownership to a pubkey.
 *
 * Ownership contract: `accessed` never moves backwards. It is written as the
 * later of the stored timestamp and `blob.uploaded`, so pass a fresh record
 * (`uploaded: now`) for a verified full upload to refresh last access, and the
 * stored record for a dedup grant to leave it untouched. `blobs` stays
 * `INSERT OR IGNORE`, so `blob.uploaded` never rewrites first-upload time.
 *
 * No owner row is created for a blob currently linked as a thumbnail: its
 * bytes are public, so possessing them proves nothing about having uploaded it.
 *
 * `ownerUploaded` is when this pubkey gained ownership; for dedup grants on an
 * existing blob it must be the current time, not the blob's first upload time.
 */
export async function insertBlob(
  db: Client,
  blob: BlobRecord,
  uploaderPubkey: string,
  ownerUploaded: number = Math.floor(Date.now() / 1000),
): Promise<void> {
  await db.batch(
    [
      {
        sql: `INSERT OR IGNORE INTO blobs (sha256, size, type, uploaded, nip94) VALUES (?, ?, ?, ?, ?)`,
        args: [
          blob.sha256,
          blob.size,
          blob.type,
          blob.uploaded,
          serializeNip94(blob.nip94),
        ],
      },
      {
        sql: `INSERT OR IGNORE INTO owners (blob, pubkey, uploaded)
              SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM media_thumbnails mt WHERE mt.thumbnail_sha256 = ?)`,
        args: [blob.sha256, uploaderPubkey, ownerUploaded, blob.sha256],
      },
      {
        sql: `INSERT INTO accessed (blob, timestamp) VALUES (?, ?)
              ON CONFLICT(blob) DO UPDATE SET timestamp = MAX(timestamp, excluded.timestamp)`,
        args: [blob.sha256, blob.uploaded],
      },
    ],
    "write",
  );
}

export async function insertBlobRecord(
  db: Client,
  blob: BlobRecord,
): Promise<void> {
  await db.batch(
    [
      {
        sql: `INSERT OR IGNORE INTO blobs (sha256, size, type, uploaded, nip94) VALUES (?, ?, ?, ?, ?)`,
        args: [
          blob.sha256,
          blob.size,
          blob.type,
          blob.uploaded,
          serializeNip94(blob.nip94),
        ],
      },
      {
        sql: `INSERT INTO accessed (blob, timestamp) VALUES (?, ?)
              ON CONFLICT(blob) DO UPDATE SET timestamp = MAX(timestamp, excluded.timestamp)`,
        args: [blob.sha256, blob.uploaded],
      },
    ],
    "write",
  );
}

export async function deleteBlob(db: Client, sha256: string): Promise<boolean> {
  const rs = await db.execute({
    sql: "DELETE FROM blobs WHERE sha256 = ?",
    args: [sha256],
  });
  return (rs.rowsAffected ?? 0) > 0;
}

/**
 * Remove a single pubkey's ownership of a blob.
 * Does NOT delete the blob row itself — use deleteBlob() for that.
 * Returns true if the owner row existed and was removed.
 */
export async function removeOwner(
  db: Client,
  sha256: string,
  pubkey: string,
): Promise<boolean> {
  const rs = await db.execute({
    sql: "DELETE FROM owners WHERE blob = ? AND pubkey = ?",
    args: [sha256, pubkey],
  });
  return (rs.rowsAffected ?? 0) > 0;
}

/**
 * Count the number of owners for a blob.
 * Returns 0 if the blob has no owners or does not exist.
 */
export async function countOwners(db: Client, sha256: string): Promise<number> {
  const rs = await db.execute({
    sql: "SELECT COUNT(*) FROM owners WHERE blob = ?",
    args: [sha256],
  });
  return (rs.rows[0]?.[0] as number) ?? 0;
}

export async function touchBlob(
  db: Client,
  sha256: string,
  timestamp: number,
): Promise<void> {
  await db.execute({
    sql: "INSERT OR REPLACE INTO accessed (blob, timestamp) VALUES (?, ?)",
    args: [sha256, timestamp],
  });
}

/** List blobs uploaded by a pubkey, sorted by upload date desc, with cursor pagination. */
export async function listBlobsByPubkey(
  db: Client,
  pubkey: string,
  opts: {
    limit?: number;
    cursor?: string;
    since?: number;
    until?: number;
    type?: string;
  },
): Promise<BlobRecord[]> {
  const limit = Math.min(opts.limit ?? 100, 1000);
  const conditions: string[] = ["o.pubkey = ?", "NOT EXISTS (SELECT 1 FROM banned_blobs ban WHERE ban.sha256 = b.sha256)"];
  const args: (string | number)[] = [pubkey];

  if (opts.type) {
    // MIME-type prefix filter (e.g. "image" -> image/*, "video/mp4" -> exact).
    // The route validates the charset; "_" is a LIKE wildcard — escape it.
    conditions.push("COALESCE(b.type, 'application/octet-stream') LIKE ? ESCAPE '\\'");
    args.push(opts.type.replace(/_/g, "\\_") + "%");
  }

  if (opts.cursor) {
    // cursor is the sha256 of the last blob in the previous page
    // We need the uploaded timestamp of the cursor blob to paginate correctly
    const cursorRs = await db.execute({
      sql: "SELECT uploaded FROM blobs WHERE sha256 = ?",
      args: [opts.cursor],
    });
    const cursorRow = cursorRs.rows[0];
    if (cursorRow) {
      conditions.push("(b.uploaded < ? OR (b.uploaded = ? AND b.sha256 > ?))");
      args.push(cursorRow[0] as number, cursorRow[0] as number, opts.cursor);
    }
  }

  if (opts.since !== undefined) {
    conditions.push("b.uploaded >= ?");
    args.push(opts.since);
  }
  if (opts.until !== undefined) {
    conditions.push("b.uploaded <= ?");
    args.push(opts.until);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rs = await db.execute({
    sql: `SELECT b.sha256, b.size, b.type, b.uploaded, b.nip94
          FROM blobs b
          JOIN owners o ON o.blob = b.sha256
          ${where}
          ORDER BY b.uploaded DESC, b.sha256 ASC
          LIMIT ?`,
    args: [...args, limit],
  });

  return rs.rows.map((row) => ({
    sha256: row[0] as string,
    size: row[1] as number,
    type: row[2] as string | null,
    uploaded: row[3] as number,
    nip94: parseNip94(row[4]),
  }));
}

/** Aggregate stats across all blobs: total count, total bytes, uploads in last 24h. */
export async function getBlobStats(db: Client): Promise<BlobStats> {
  const rs = await db.execute(`
    SELECT
      COUNT(*),
      COALESCE(SUM(size), 0),
      COUNT(CASE WHEN uploaded > unixepoch() - 86400 THEN 1 END)
    FROM blobs
  `);
  const row = rs.rows[0];
  return {
    blobCount: row[0] as number,
    totalSize: row[1] as number,
    dailyUploads: row[2] as number,
  };
}

/** Returns the optimized blob SHA-256 for a given original SHA-256, or null if not found. */
export async function getMediaDerivative(
  db: Client,
  originalSha256: string,
): Promise<string | null> {
  const rs = await db.execute({
    sql: "SELECT optimized_sha256 FROM media_derivatives WHERE original_sha256 = ? LIMIT 1",
    args: [originalSha256],
  });
  const row = rs.rows[0];
  if (!row) return null;
  return row[0] as string;
}

/** Records an original → optimized SHA-256 mapping in media_derivatives. */
export async function insertMediaDerivative(
  db: Client,
  originalSha256: string,
  optimizedSha256: string,
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO media_derivatives (original_sha256, optimized_sha256) VALUES (?, ?)
          ON CONFLICT(original_sha256) DO UPDATE SET optimized_sha256 = excluded.optimized_sha256`,
    args: [originalSha256, optimizedSha256],
  });
}

export async function getMediaThumbnail(
  db: Client,
  parentSha256: string,
): Promise<BlobRecord | null> {
  const rs = await db.execute({
    sql: `SELECT b.sha256, b.size, b.type, b.uploaded, b.nip94
          FROM media_thumbnails mt
          JOIN blobs b ON b.sha256 = mt.thumbnail_sha256
          WHERE mt.parent_sha256 = ?
          LIMIT 1`,
    args: [parentSha256],
  });
  const row = rs.rows[0];
  if (!row) return null;
  return {
    sha256: row[0] as string,
    size: row[1] as number,
    type: row[2] as string | null,
    uploaded: row[3] as number,
    nip94: parseNip94(row[4]),
  };
}

export async function insertMediaThumbnail(
  db: Client,
  parentSha256: string,
  thumbnailSha256: string,
): Promise<void> {
  await db.execute({
    sql: "INSERT OR REPLACE INTO media_thumbnails (parent_sha256, thumbnail_sha256) VALUES (?, ?)",
    args: [parentSha256, thumbnailSha256],
  });
}

export async function getMediaThumbnailsForParent(
  db: Client,
  parentSha256: string,
): Promise<BlobRecord[]> {
  const rs = await db.execute({
    sql: `SELECT b.sha256, b.size, b.type, b.uploaded, b.nip94
          FROM media_thumbnails mt
          JOIN blobs b ON b.sha256 = mt.thumbnail_sha256
          WHERE mt.parent_sha256 = ?`,
    args: [parentSha256],
  });
  return rs.rows.map((row) => ({
    sha256: row[0] as string,
    size: row[1] as number,
    type: row[2] as string | null,
    uploaded: row[3] as number,
    nip94: parseNip94(row[4]),
  }));
}

/** True when the hash is the generated thumbnail of a stored (non-deleted) parent blob. */
export async function isThumbnailOfStoredBlob(db: Client, sha256: string): Promise<boolean> {
  const rs = await db.execute({
    sql: `SELECT EXISTS (
            SELECT 1 FROM media_thumbnails mt
            JOIN blobs p ON p.sha256 = mt.parent_sha256
            WHERE mt.thumbnail_sha256 = ?)`,
    args: [sha256],
  });
  return Number(rs.rows[0][0]) === 1;
}

/** Check whether a pubkey is an owner of a blob. */
export async function isOwner(
  db: Client,
  sha256: string,
  pubkey: string,
): Promise<boolean> {
  const rs = await db.execute({
    sql: "SELECT 1 FROM owners WHERE blob = ? AND pubkey = ? LIMIT 1",
    args: [sha256, pubkey],
  });
  return rs.rows.length > 0;
}

/** Extended BlobRecord that includes last-access timestamp for prune evaluation. */
export interface BlobPruneRecord extends BlobRecord {
  /** Unix timestamp from the accessed table, or null if the blob has never been accessed. */
  accessed: number | null;
  owners: string[];
  thumbnail: boolean;
  pruneSource: PruneSource;
}

export type PruneSource = "accessed" | "uploaded";

export interface PruneCursor {
  timestamp: number;
  sha256: string;
}

/** What a prune recheck compares its scanned candidate with: the stored type, the first upload and the last access. */
export interface BlobRetention {
  type: string | null;
  uploaded: number;
  /** Unix timestamp from the accessed table, or null if the blob has never been accessed. */
  accessed: number | null;
}

/** Fresh retention fields for one stored blob, read in one statement. Null when no row is stored. */
export async function getBlobRetention(
  db: Client,
  sha256: string,
): Promise<BlobRetention | null> {
  const rs = await db.execute({
    sql: `SELECT b.type, b.uploaded, a.timestamp
          FROM blobs b LEFT JOIN accessed a ON a.blob = b.sha256
          WHERE b.sha256 = ?`,
    args: [sha256],
  });
  const row = rs.rows[0];
  if (!row) return null;
  return {
    type: row[0] as string | null,
    uploaded: row[1] as number,
    accessed: row[2] as number | null,
  };
}

export async function getBlobsForPrune(
  db: Client,
  cutoff: number,
  limit: number,
  source: PruneSource,
  cursor?: PruneCursor,
): Promise<BlobPruneRecord[]> {
  const timestamp = source === "accessed" ? "a.timestamp" : "b.uploaded";
  const tieBreaker = source === "accessed" ? "a.blob" : "b.sha256";
  const joinAccessed = source === "accessed" ? "JOIN accessed a ON a.blob = b.sha256" : "";
  const conditions = [`${timestamp} < ?`, "NOT EXISTS (SELECT 1 FROM banned_blobs ban WHERE ban.sha256 = b.sha256)"];
  const args: (string | number)[] = [cutoff];

  if (cursor) {
    conditions.push(`(${timestamp}, ${tieBreaker}) > (?, ?)`);
    args.push(cursor.timestamp, cursor.sha256);
  }

  const sql = `
    SELECT b.sha256, b.size, b.type, b.uploaded, b.nip94,
           ${source === "accessed" ? "a.timestamp" : "(SELECT a.timestamp FROM accessed a WHERE a.blob = b.sha256)"} AS accessed,
           COALESCE((SELECT GROUP_CONCAT(o.pubkey, ',') FROM owners o WHERE o.blob = b.sha256), '') AS owners,
           EXISTS (SELECT 1 FROM media_thumbnails mt WHERE mt.thumbnail_sha256 = b.sha256) AS thumbnail
    FROM blobs b
    ${joinAccessed}
    WHERE ${conditions.join(" AND ")}
    ORDER BY ${timestamp} ASC, ${tieBreaker} ASC
    LIMIT ?
  `;
  args.push(limit);

  const rs = await db.execute({ sql, args });
  return rs.rows.map((row) => ({
    sha256: row[0] as string,
    size: row[1] as number,
    type: row[2] as string | null,
    uploaded: row[3] as number,
    nip94: parseNip94(row[4]),
    accessed: row[5] as number | null,
    owners: row[6] ? (row[6] as string).split(",") : [],
    thumbnail: Boolean(row[7]),
    pruneSource: source,
  }));
}

export interface AdminBlobRecord extends BlobRecord {
  owners: string[];
}

/** Valid column names for blob list sorting (allowlist against SQL injection). */
const BLOB_SORT_COLUMNS = new Set(["sha256", "type", "size", "uploaded"]);

/**
 * List all blobs with their owners joined. Supports filter, sort, and
 * LIMIT/OFFSET pagination for the admin react-admin data provider.
 *
 * @param opts.filter.q     Full-text search across sha256 and type columns.
 * @param opts.filter.type  Exact MIME type or array of MIME types (IN clause).
 * @param opts.sort         [column, "ASC"|"DESC"]. Column must be in BLOB_SORT_COLUMNS.
 * @param opts.limit        LIMIT clause value.
 * @param opts.offset       OFFSET clause value.
 */
export async function listAllBlobs(
  db: Client,
  opts: {
    filter?: { q?: string; type?: string | string[]; owner?: string };
    sort?: [string, string];
    limit?: number;
    offset?: number;
  } = {},
): Promise<AdminBlobRecord[]> {
  const conditions: string[] = [];
  const args: (string | number)[] = [];

  if (opts.filter?.q) {
    conditions.push("(b.sha256 LIKE ? OR b.type LIKE ?)");
    args.push(`%${opts.filter.q}%`, `%${opts.filter.q}%`);
  }
  if (opts.filter?.owner) {
    conditions.push("EXISTS (SELECT 1 FROM owners ox WHERE ox.blob = b.sha256 AND ox.pubkey = ?)");
    args.push(opts.filter.owner);
  }
  if (opts.filter?.type !== undefined) {
    const types = Array.isArray(opts.filter.type) ? opts.filter.type : [opts.filter.type];
    if (types.length === 1) {
      conditions.push("b.type = ?");
      args.push(types[0]);
    } else if (types.length > 1) {
      conditions.push(`b.type IN (${types.map(() => "?").join(", ")})`);
      args.push(...types);
    }
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const [sortCol, sortDir] = opts.sort ?? ["uploaded", "DESC"];
  const safeCol = BLOB_SORT_COLUMNS.has(sortCol) ? sortCol : "uploaded";
  const safeDir = sortDir === "ASC" ? "ASC" : "DESC";

  let sql = `
    SELECT b.sha256, b.size, b.type, b.uploaded, b.nip94,
           COALESCE(GROUP_CONCAT(o.pubkey, ','), '') AS owners
    FROM blobs b
    LEFT JOIN owners o ON o.blob = b.sha256
    ${where}
    GROUP BY b.sha256
    ORDER BY b.${safeCol} ${safeDir}
  `;

  if (opts.limit !== undefined) {
    sql += ` LIMIT ?`;
    args.push(opts.limit);
  }
  if (opts.offset !== undefined) {
    sql += ` OFFSET ?`;
    args.push(opts.offset);
  }

  const rs = await db.execute({ sql, args });
  return rs.rows.map((row) => ({
    sha256: row[0] as string,
    size: row[1] as number,
    type: row[2] as string | null,
    uploaded: row[3] as number,
    nip94: parseNip94(row[4]),
    owners: row[5] ? (row[5] as string).split(",") : [],
  }));
}

/**
 * Count all blobs matching an optional filter.
 * Used to compute the Content-Range total for admin blob list responses.
 */
export async function countBlobs(
  db: Client,
  filter?: { q?: string; type?: string | string[]; owner?: string },
): Promise<number> {
  const conditions: string[] = [];
  const args: (string | number)[] = [];

  if (filter?.q) {
    conditions.push("(sha256 LIKE ? OR type LIKE ?)");
    args.push(`%${filter.q}%`, `%${filter.q}%`);
  }
  if (filter?.owner) {
    conditions.push("EXISTS (SELECT 1 FROM owners ox WHERE ox.blob = blobs.sha256 AND ox.pubkey = ?)");
    args.push(filter.owner);
  }
  if (filter?.type !== undefined) {
    const types = Array.isArray(filter.type) ? filter.type : [filter.type];
    if (types.length === 1) {
      conditions.push("type = ?");
      args.push(types[0]);
    } else if (types.length > 1) {
      conditions.push(`type IN (${types.map(() => "?").join(", ")})`);
      args.push(...types);
    }
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rs = await db.execute({
    sql: `SELECT COUNT(*) FROM blobs ${where}`,
    args,
  });
  return (rs.rows[0]?.[0] as number) ?? 0;
}

/** User record for the admin API — pubkey plus list of owned blob hashes. */
export interface AdminUserRecord {
  pubkey: string;
  blobs: string[];
}

/** Valid column names for user list sorting (allowlist). */
const USER_SORT_COLUMNS = new Set(["pubkey"]);

/**
 * List all users (distinct pubkeys in the owners table) with their blob hashes.
 * Supports filter, sort, and LIMIT/OFFSET pagination for the admin data provider.
 */
export async function listAllUsers(
  db: Client,
  opts: {
    filter?: { q?: string; pubkey?: string };
    sort?: [string, string];
    limit?: number;
    offset?: number;
  } = {},
): Promise<AdminUserRecord[]> {
  const conditions: string[] = [];
  const args: (string | number)[] = [];

  if (opts.filter?.q) {
    conditions.push("o.pubkey LIKE ?");
    args.push(`%${opts.filter.q}%`);
  }
  if (opts.filter?.pubkey) {
    conditions.push("o.pubkey = ?");
    args.push(opts.filter.pubkey);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const [sortCol, sortDir] = opts.sort ?? ["pubkey", "ASC"];
  const safeCol = USER_SORT_COLUMNS.has(sortCol) ? sortCol : "pubkey";
  const safeDir = sortDir === "ASC" ? "ASC" : "DESC";

  let sql = `
    SELECT o.pubkey, GROUP_CONCAT(o.blob, ',') AS blobs
    FROM owners o
    ${where}
    GROUP BY o.pubkey
    ORDER BY o.${safeCol} ${safeDir}
  `;

  if (opts.limit !== undefined) {
    sql += ` LIMIT ?`;
    args.push(opts.limit);
  }
  if (opts.offset !== undefined) {
    sql += ` OFFSET ?`;
    args.push(opts.offset);
  }

  const rs = await db.execute({ sql, args });
  return rs.rows.map((row) => ({
    pubkey: row[0] as string,
    blobs: row[1] ? (row[1] as string).split(",") : [],
  }));
}

/**
 * Count distinct users (pubkeys) matching an optional filter.
 * Used to compute the Content-Range total for admin user list responses.
 */
export async function countUsers(
  db: Client,
  filter?: { q?: string; pubkey?: string },
): Promise<number> {
  const conditions: string[] = [];
  const args: (string | number)[] = [];

  if (filter?.q) {
    conditions.push("pubkey LIKE ?");
    args.push(`%${filter.q}%`);
  }
  if (filter?.pubkey) {
    conditions.push("pubkey = ?");
    args.push(filter.pubkey);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rs = await db.execute({
    sql: `SELECT COUNT(DISTINCT pubkey) FROM owners ${where}`,
    args,
  });
  return (rs.rows[0]?.[0] as number) ?? 0;
}

export async function listBlobsByPubkeyAdmin(
  db: Client,
  pubkey: string,
  opts: { limit?: number; offset?: number } = {},
): Promise<BlobRecord[]> {
  const limit = opts.limit ?? 50;
  const offset = opts.offset ?? 0;

  const rs = await db.execute({
    sql: `SELECT b.sha256, b.size, b.type, b.uploaded, b.nip94
          FROM blobs b
          JOIN owners o ON o.blob = b.sha256
          WHERE o.pubkey = ?
          ORDER BY b.uploaded DESC, b.sha256 ASC
          LIMIT ? OFFSET ?`,
    args: [pubkey, limit, offset],
  });

  return rs.rows.map((row) => ({
    sha256: row[0] as string,
    size: row[1] as number,
    type: row[2] as string | null,
    uploaded: row[3] as number,
    nip94: parseNip94(row[4]),
  }));
}

export async function countBlobsByPubkey(
  db: Client,
  pubkey: string,
): Promise<number> {
  const rs = await db.execute({
    sql: "SELECT COUNT(*) FROM owners WHERE pubkey = ?",
    args: [pubkey],
  });
  return (rs.rows[0]?.[0] as number) ?? 0;
}

export interface OwnerlessScanRecord {
  size: number;
  sha256: string;
  type: string | null;
  prunable: boolean;
}

export async function getOwnerlessBlobCandidates(
  db: Client,
  limit: number,
  cursor?: string,
): Promise<OwnerlessScanRecord[]> {
  const cursorCondition = cursor ? "WHERE b.sha256 > ?" : "";
  const rs = await db.execute({
    sql: `
      SELECT b.sha256, b.type,
              NOT EXISTS (SELECT 1 FROM owners o WHERE o.blob = b.sha256)
               AND NOT EXISTS (SELECT 1 FROM banned_blobs ban WHERE ban.sha256 = b.sha256)
              AND NOT EXISTS (SELECT 1 FROM media_thumbnails mt WHERE mt.thumbnail_sha256 = b.sha256) AS prunable,
              b.size
      FROM blobs b
      ${cursorCondition}
      ORDER BY b.sha256 ASC
      LIMIT ?
    `,
    args: cursor ? [cursor, limit] : [limit],
  });
  return rs.rows.map((row) => ({
    sha256: row[0] as string,
    type: row[1] as string | null,
    prunable: Boolean(row[2]),
    size: Number(row[3]),
  }));
}
