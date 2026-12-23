/**
 * ModerationService — local pubkey and blob bans (docs/moderation/local-bans.md). Main thread
 * only; attached to the runtime as `runtime.moderation`.
 *
 * Request-path checks:
 * - isPubkeyBanned(): synchronous, in-memory.
 * - isHashBanned(): local raw-hash ban (one indexed lookup).
 */

import type { Client } from "@libsql/client";
import type { IBlobStorage } from "../storage/interface.ts";
import { BAN_CATEGORIES, type BanCategory, HEX64_RE, normalizePubkey } from "../policy/moderation-schema.ts";
import {
  type BannedBlobRecord,
  type BannedPubkeyRecord,
  createModerationDatabase,
  type ListedBannedBlobRecord,
  type ModerationDatabase,
  type Page,
  type PageQuery,
  type SkippedBlobRecord,
} from "../db/moderation/index.ts";
import { removeStoredBlob } from "./remove-blob.ts";
import { mimeToExt } from "../utils/mime.ts";

/** Invalid input to a moderation operation (maps to HTTP 400). */
export class ModerationInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModerationInputError";
  }
}

export interface BanPubkeyInput {
  /** Hex or npub. */
  pubkey: string;
  reason?: BanCategory | null;
  note?: string | null;
  content?: "keep" | "remove" | "ban";
  scope?: "unique" | "all";
}

export interface BanPubkeyResult {
  pubkey: string;
  /** @deprecated Always zero: actions retain ownership or delete the content itself. */
  removedOwnership: number;
  /** Hashes whose records were deleted. */
  deleted: string[];
  banned: string[];
  /**
   * Blobs the scope left available, with their owners: shared blobs under `unique`, and
   * generated thumbnails that have an owner or serve an unaffected parent in both scopes.
   * The first 500; `skippedCount` is exact.
   */
  skipped: SkippedBlobRecord[];
  skippedCount: number;
}

export interface BanBlobInput {
  sha256: string;
  category: BanCategory;
  note?: string | null;
}

export interface BanBlobResult {
  /** Every hash that now has a ban row: the blob and its related derivative/original/thumbnails. */
  banned: string[];
  /** Hashes whose stored records were deleted. */
  deleted: string[];
  /** @deprecated Always zero: bans retain reports. Kept for API compatibility. */
  reportsResolved: number;
}

export class ModerationService {
  /** Moderation queries over the runtime database. */
  readonly database: ModerationDatabase;
  private readonly bannedPubkeys = new Set<string>();

  constructor(
    db: Client,
    private readonly storage: IBlobStorage,
  ) {
    this.database = createModerationDatabase(db);
  }

  /** Load banned pubkeys into memory. */
  async init(): Promise<void> {
    this.bannedPubkeys.clear();
    for (const pubkey of await this.database.loadBannedPubkeys()) this.bannedPubkeys.add(pubkey);
  }

  // --- Request-path checks ---

  isPubkeyBanned(pubkey: string): boolean {
    return this.bannedPubkeys.has(pubkey);
  }

  /** True when the hash has a local blob ban. */
  isHashBanned(sha256: string): Promise<boolean> {
    return this.database.isBlobBanned(sha256);
  }

  // --- Pubkey bans ---

  async banPubkey(input: BanPubkeyInput): Promise<BanPubkeyResult> {
    const pubkey = normalizePubkey(input.pubkey);
    if (!pubkey) throw new ModerationInputError("Expected a 64-character hex pubkey or an npub");
    const reason = input.reason ?? null;
    if (reason !== null && !(BAN_CATEGORIES as readonly string[]).includes(reason)) throw new ModerationInputError(`Unknown ban reason "${reason}"`);
    const content = input.content ?? "ban";
    const scope = input.scope ?? "unique";
    if (!["keep", "remove", "ban"].includes(content)) throw new ModerationInputError("Unknown content action");
    if (!["unique", "all"].includes(scope)) throw new ModerationInputError("Unknown ownership scope");
    await this.database.upsertBannedPubkey({ pubkey, reason, note: input.note?.trim() || null });
    this.bannedPubkeys.add(pubkey);

    const result: BanPubkeyResult = { pubkey, removedOwnership: 0, deleted: [], banned: [], skipped: [], skippedCount: 0 };
    if (content !== "keep") {
      const { affected, skipped } = await this.database.listUserContent(pubkey, scope);
      result.skipped = skipped.items;
      result.skippedCount = skipped.total;
      if (content === "ban") {
        await this.database.upsertBannedBlobs(affected.map((sha256) => ({ sha256, category: reason ?? "other", note: input.note?.trim() || null })));
        result.banned = affected;
      } else {
        for (const hash of affected) {
          if (await this.removeContent(hash)) result.deleted.push(hash);
        }
      }
    }
    console.log(
      `[moderation] Banned pubkey ${pubkey} (content=${content}, scope=${scope}, banned=${result.banned.length}, deleted=${result.deleted.length}, skipped=${result.skippedCount})`,
    );
    return result;
  }

  async unbanPubkey(pubkey: string): Promise<boolean> {
    const hex = normalizePubkey(pubkey);
    if (!hex) throw new ModerationInputError("Expected a 64-character hex pubkey or an npub");
    this.bannedPubkeys.delete(hex);
    return await this.database.deleteBannedPubkey(hex);
  }

  getBannedPubkey(pubkey: string): Promise<BannedPubkeyRecord | null> {
    return this.database.getBannedPubkey(pubkey);
  }

  listBannedPubkeys(query: PageQuery): Promise<Page<BannedPubkeyRecord>> {
    return this.database.listBannedPubkeys(query);
  }

  // --- Blob bans ---

  /**
   * Ban a hash and its related media, retaining stored files, ownership, and reports.
   */
  async banBlob(input: BanBlobInput): Promise<BanBlobResult> {
    if (!HEX64_RE.test(input.sha256)) throw new ModerationInputError("Expected a 64-character lowercase hex SHA-256");
    if (!(BAN_CATEGORIES as readonly string[]).includes(input.category)) throw new ModerationInputError(`Unknown ban category "${input.category}"`);
    const note = input.note?.trim() || null;
    // Collect relations before deleting anything: deleting a blob cascades its relation rows.
    const hashes = [input.sha256, ...await this.database.getRelatedHashes(input.sha256)];
    await this.database.upsertBannedBlobs(hashes.map((sha256) => ({ sha256, category: input.category, note })));

    console.log(`[moderation] Banned blob ${input.sha256} (${input.category}) and ${hashes.length - 1} related hash(es)`);
    return { banned: hashes, deleted: [], reportsResolved: 0 };
  }

  /** Keep the ban and reports. Delete storage first so failed cleanup remains retryable. */
  async deleteBannedContent(sha256: string): Promise<boolean> {
    if (!HEX64_RE.test(sha256)) throw new ModerationInputError("Expected a 64-character lowercase hex SHA-256");
    if (!(await this.database.isBlobBanned(sha256))) return false;
    await this.removeContent(sha256);
    return true;
  }

  async cleanupBannedContent(): Promise<number> {
    let deleted = 0;
    for (;;) {
      const hashes = await this.database.listStoredBannedHashes(200);
      if (!hashes.length) return deleted;
      for (const hash of hashes) {
        if (await this.removeContent(hash)) deleted++;
      }
    }
  }

  /**
   * Remove a stored blob for every owner, with the generated thumbnails that no owner or
   * other stored blob still uses. Records go before files; storage failures are logged.
   * Returns the hashes whose records were removed (the blob and its thumbnails); none when
   * the hash has no record.
   */
  purgeStored(sha256: string): Promise<string[]> {
    return removeStoredBlob(this.database, this.storage, sha256);
  }

  private async removeContent(sha256: string): Promise<boolean> {
    const blob = await this.database.getBlob(sha256);
    if (!blob) return false;
    await this.storage.remove(sha256, mimeToExt(blob.type));
    return await this.database.deleteBlob(sha256);
  }

  /** Lift a blob ban (this hash only), restoring public access to retained files. */
  unbanBlob(sha256: string): Promise<boolean> {
    return this.database.deleteBannedBlob(sha256);
  }

  getBannedBlob(sha256: string): Promise<BannedBlobRecord | null> {
    return this.database.getBannedBlob(sha256);
  }

  listBannedBlobs(query: PageQuery & { category?: string }): Promise<Page<ListedBannedBlobRecord>> {
    return this.database.listBannedBlobs(query);
  }
}
