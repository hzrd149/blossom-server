/**
 * Prune engine — deletes expired and ownerless blobs on a schedule.
 *
 * Two phases per run:
 *   Phase 1 — Rule-based expiry: use last access (falling back to upload time)
 *             by default, or first upload time for rules with basis: uploaded.
 *   Phase 2 — Ownerless cleanup (optional): delete blobs with no owner rows.
 *
 * Fixes vs the legacy Node.js implementation:
 *   - Expiry cutoff is `now - duration` (correct), not `now + duration` (legacy bug)
 *   - Ownerless phase calls storage.remove() to delete the physical file
 *     (legacy bug: only deleted the DB row, leaving files on disk as orphans)
 *   - Per-blob errors are caught individually; the loop always completes
 *   - Returns a summary { deleted, errors } rather than silently swallowing errors
 */

import type { Client } from "@libsql/client";
import { withBlobDeletionLocks } from "../storage/blob-deletion.ts";
import type { StorageRule } from "../policy/rule-schema.ts";
import type { IBlobStorage } from "../storage/interface.ts";
import {
  type BlobPruneRecord,
  countOwners,
  deleteBlob,
  getBlobRetention,
  getBlobsForPrune,
  getOwnerlessBlobCandidates,
  isThumbnailOfStoredBlob,
  type OwnerlessScanRecord,
  type PruneCursor,
  type PruneSource,
} from "../db/blobs.ts";
import { mimeToExt } from "../utils/mime.ts";
import { getGoverningRuleIndex, parseDuration } from "./rules.ts";
import type { OperationMetrics } from "../metrics/operations.ts";
import { isBlobBanned } from "../db/moderation/bans.ts";

export interface PruneResult {
  /** Total blobs removed (DB row + physical file) this run. */
  deleted: number;
  /** Query, rule-validation, and deletion errors in this run. */
  errors: number;
}

interface RulePruneState {
  accessed?: PruneCursor;
  uploaded?: PruneCursor;
  nextSource: PruneSource;
}

export interface PruneState {
  rules: RulePruneState[];
  ownerless?: string;
}

/** Why a blob was (or, in a dry run, would be) deleted. */
export type PruneReason =
  | { kind: "rule"; ruleIndex: number; basis: PruneSource; basisTimestamp: number }
  | { kind: "ownerless" }
  | { kind: "thumbnail"; parent: string };

export interface PruneCandidate {
  sha256: string;
  size: number;
  type: string | null;
  reason: PruneReason;
}

export interface PruneHooks {
  /** When true, nothing is deleted; candidates are reported through onCandidate/onDeleted only. */
  dryRun?: boolean;
  /** Called after each successful deletion (or for each candidate in a dry run). Must not throw. */
  onDeleted?: (candidate: PruneCandidate) => void;
}

export function createPruneState(): PruneState {
  return { rules: [] };
}

function getRuleState(state: PruneState, index: number): RulePruneState {
  return state.rules[index] ??= { nextSource: "accessed" };
}

async function getRuleCandidates(
  db: Client,
  rule: StorageRule,
  cutoff: number,
  batchSize: number,
  state: RulePruneState,
  onError: () => void,
): Promise<BlobPruneRecord[]> {
  const first = state.nextSource;
  const sources: PruneSource[] = rule.basis === "uploaded" ? ["uploaded"] : [first, first === "accessed" ? "uploaded" : "accessed"];
  if (rule.basis !== "uploaded") state.nextSource = sources[1];

  const rows: BlobPruneRecord[] = [];
  for (const source of sources) {
    const remaining = batchSize - rows.length;
    if (remaining === 0) break;

    let page: BlobPruneRecord[];
    try {
      page = await getBlobsForPrune(db, cutoff, remaining, source, state[source]);
    } catch (err) {
      console.warn(`[prune] Failed to query ${source} blobs for rule type="${rule.type}":`, err);
      onError();
      continue;
    }
    rows.push(...page);

    if (page.length < remaining) {
      state[source] = undefined;
    } else {
      const last = page.at(-1)!;
      state[source] = {
        timestamp: source === "accessed" ? last.accessed! : last.uploaded,
        sha256: last.sha256,
      };
    }
  }

  return rows;
}

/**
 * Run one prune cycle: rule-based expiry + optional ownerless cleanup.
 *
 * Safe to call from a recurring setTimeout loop — never throws.
 * All per-blob errors are caught, counted, and logged as warnings.
 *
 * Each rule and the ownerless phase examine at most `batchSize` blobs, so the
 * cost of a cycle is bounded by configuration rather than by store size.
 * Persistent cursors continue each scan next cycle and wrap after reaching the
 * end, preventing a failed row from blocking everything behind it.
 */
export async function pruneStorage(
  db: Client,
  storage: IBlobStorage,
  rules: StorageRule[],
  removeWhenNoOwners: boolean,
  batchSize = 1000,
  state = createPruneState(),
  metrics?: OperationMetrics,
  hooks: PruneHooks = {},
): Promise<PruneResult> {
  let deleted = 0;
  let errors = 0;
  const dryRun = hooks.dryRun === true;
  const report = (candidate: PruneCandidate) => {
    try {
      hooks.onDeleted?.(candidate);
    } catch (err) {
      console.warn("[prune] onDeleted hook failed:", err);
    }
  };

  /** Delete a blob plus its generated thumbnails (or only report them in a dry run). */
  const removeBlob = (row: BlobPruneRecord | OwnerlessScanRecord, reason: PruneReason) =>
    withBlobDeletionLocks(db, row.sha256, async (linked) => {
      // The scan precedes lease acquisition. Skip stale candidates after a concurrent upload or read.
      const current = await getBlobRetention(db, row.sha256);
      if (!current || current.type !== row.type || await isThumbnailOfStoredBlob(db, row.sha256)) return;
      if ("uploaded" in row && current.uploaded !== row.uploaded) return;
      // A read or a verified re-upload after the scan moves `accessed`. Under access-based retention
      // the scanned value no longer decides expiry, so the blob is left for a later cycle.
      if ("accessed" in row && reason.kind === "rule" && rules[reason.ruleIndex].basis !== "uploaded" && current.accessed !== row.accessed) return;
      if (await countOwners(db, row.sha256) !== ("owners" in row ? row.owners.length : 0)) return;
      const thumbnails = [];
      for (const thumbnail of linked) {
        if (!(await isBlobBanned(db, thumbnail.sha256))) thumbnails.push(thumbnail);
      }
      if (!dryRun) {
        // Keep all metadata (including thumbnail links) until storage cleanup succeeds,
        // so a later cycle can retry failures. Already-missing files are safe to retry.
        await storage.remove(row.sha256, mimeToExt(row.type));
        for (const thumbnail of thumbnails) {
          await storage.remove(thumbnail.sha256, mimeToExt(thumbnail.type));
        }
        await deleteBlob(db, row.sha256); // FK cascade removes owners + accessed rows
        metrics?.add("blossom_prune_deleted_bytes_total", "", row.size, "Logical bytes removed by pruning; not physical backend usage.");
      }
      deleted++;
      report({ sha256: row.sha256, size: row.size, type: row.type, reason });
      for (const thumbnail of thumbnails) {
        if (!dryRun) {
          await deleteBlob(db, thumbnail.sha256);
          metrics?.add("blossom_prune_deleted_bytes_total", "", thumbnail.size, "Logical bytes removed by pruning; not physical backend usage.");
        }
        deleted++;
        report({ ...thumbnail, reason: { kind: "thumbnail", parent: row.sha256 } });
      }
    });

  // Tracks sha256 hashes processed in this run to avoid double-deletion when
  // multiple rules overlap (e.g. "image/*" and "*" could match the same blob).
  const checked = new Set<string>();

  const now = Math.floor(Date.now() / 1000);

  for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex++) {
    const rule = rules[ruleIndex];
    let cutoffSeconds: number;
    try {
      cutoffSeconds = now - parseDuration(rule.expiration);
    } catch (err) {
      errors++;
      console.warn(
        `[prune] Skipping rule (invalid expiration "${rule.expiration}"):`,
        err,
      );
      continue;
    }

    let rows;
    try {
      rows = await getRuleCandidates(db, rule, cutoffSeconds, batchSize, getRuleState(state, ruleIndex), () => {
        errors++;
      });
    } catch (err) {
      console.warn(
        `[prune] Failed to query blobs for rule type="${rule.type}":`,
        err,
      );
      errors++;
      continue;
    }

    for (const row of rows) {
      if (row.thumbnail) continue;
      if (rule.basis !== "uploaded" && row.pruneSource === "uploaded" && row.accessed !== null) continue;

      // SQL finds candidates for this rule, but ordered rules are a first-match
      // policy. A candidate governed by an earlier rule must never be deleted by
      // a later, shorter retention rule.
      if (getGoverningRuleIndex(row, rules) !== ruleIndex) continue;
      if (checked.has(row.sha256)) continue;
      checked.add(row.sha256);

      // Expiry is decided in SQL now, so this is a guard rather than a filter:
      // it should never reject a row. Kept because the failure it protects
      // against — a query change that widens the match — deletes user data.
      const basisTimestamp = rule.basis === "uploaded" ? row.uploaded : row.accessed ?? row.uploaded;

      if (basisTimestamp < cutoffSeconds) {
        try {
          await removeBlob(row, {
            kind: "rule",
            ruleIndex,
            basis: rule.basis === "uploaded" || row.accessed === null ? "uploaded" : "accessed",
            basisTimestamp,
          });
        } catch (err) {
          console.warn(`[prune] Failed to delete blob ${row.sha256}:`, err);
          errors++;
        }
      }
    }
  }

  if (removeWhenNoOwners) {
    let candidates: OwnerlessScanRecord[];
    try {
      candidates = await getOwnerlessBlobCandidates(db, batchSize, state.ownerless);
      state.ownerless = candidates.length < batchSize ? undefined : candidates.at(-1)!.sha256;
    } catch (err) {
      console.warn("[prune] Failed to query ownerless blobs:", err);
      errors++;
      candidates = [];
    }

    for (const row of candidates) {
      if (!row.prunable) continue;
      if (checked.has(row.sha256)) continue;
      checked.add(row.sha256);

      try {
        // Ownerless cleanup also removes the physical file (legacy bug: it never did).
        await removeBlob(row, { kind: "ownerless" });
      } catch (err) {
        console.warn(
          `[prune] Failed to delete ownerless blob ${row.sha256}:`,
          err,
        );
        errors++;
      }
    }
  }

  return { deleted, errors };
}
