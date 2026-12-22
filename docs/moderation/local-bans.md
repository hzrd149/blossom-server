# Local bans

- **Status:** Draft
- **Implemented in:** —

## Summary

Administrators can ban **pubkeys** and **blob hashes** on their own server. Bans are stored in the server database, enforced on every route that accepts content
or reports, and never leave the server.

Local bans are always enabled. They require no configuration, no Nostr relays, and no server key.

## Terms

- **Banned pubkey:** an uploader key that the server refuses to accept content or reports from.
- **Banned blob:** a hash the server refuses to serve or accept on upload/mirror. Existing files are retained offline until explicitly deleted.

## Pubkey bans

A pubkey ban records:

| Field     | Description                                               |
| --------- | --------------------------------------------------------- |
| `pubkey`  | Banned key (64 hex characters).                           |
| `reason`  | Optional category (NIP-56 report type or `other`).        |
| `note`    | Optional free-text note for administrators. Never shared. |
| `created` | Unix timestamp of the ban.                                |

When creating a pubkey ban, the administrator chooses what happens to existing content:

- `keep`: existing blobs remain available.
- `ban` (default): affected blobs are banned, retaining files, ownership, and reports. They are hidden from downloads and public lists and excluded from
  pruning.
- `remove`: affected files and blob records are permanently deleted, not merely disassociated from the user. Reports are retained.

The independent `scope` is `unique` (default) or `all`:

- `unique`: only blobs with no other owner are affected. Thumbnails used by other owners' stored content are preserved.
- `all`: every blob owned by the user is affected, including shared blobs, for **all owners**.

Exclusively used generated thumbnails follow affected parent blobs. Thumbnails owned by others or used by unrelated parents are preserved unless explicitly
included as owned blobs in `all` scope. Scope has no effect on `keep`.

What `unique` leaves out is decided by the other owners, and any Nostr key can make a blob shared by re-uploading its bytes. A blob that a second key uploaded
before the ban therefore stays available, served, and owned by every owner, including the banned pubkey. The ban reports each skipped blob with its owners, so
the administrator can repeat the ban with scope `all` when the other owners are not wanted either. A generated thumbnail that another key owns is skipped by
both scopes: ban or delete it from its blob page.

Removing a pubkey ban restores the ability to upload. It does not lift blob bans or restore deleted content. Blob bans are managed separately in Moderation.

### Enforcement

A request authenticated (BUD-11) by a banned pubkey is rejected with HTTP **403** and an `X-Reason` header on:

| Route                         | Notes                                                  |
| ----------------------------- | ------------------------------------------------------ |
| `PUT /upload`, `HEAD /upload` | Before any body bytes are read; the body is cancelled. |
| `PUT /mirror`                 | Before the remote fetch starts.                        |
| `PUT /media`, `HEAD /media`   | Before any body bytes are read; the body is cancelled. |
| `PUT /report`                 | Reports filed by banned pubkeys are not stored.        |

The rejection reason is `X-Reason: pubkey is banned`. `PUT /report` is also rejected when the kind 1984 report event itself is signed by a banned pubkey, with
or without BUD-11 auth.

`DELETE /:sha256` by a banned pubkey remains allowed, so users can still remove their own content. `GET /list/:pubkey` is not affected by the ban itself.

Anonymous uploads (when `upload.requireAuth` is false) cannot be attributed to a pubkey and are not affected by pubkey bans.

## Blob bans

A blob ban records:

| Field      | Description                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------- |
| `sha256`   | Banned blob hash.                                                                                   |
| `category` | NIP-56 report type (`nudity`, `malware`, `profanity`, `illegal`, `spam`, `impersonation`, `other`). |
| `note`     | Optional free-text note for administrators. Never shared.                                           |
| `created`  | Unix timestamp of the ban.                                                                          |

The raw `sha256` is stored so that the server can check incoming hashes with one indexed lookup and so the administrator can find and undo a ban.

Creating a blob ban:

1. Takes content offline for all owners, retaining files, database records, ownership, and reports.
2. Applies the same ban to related derived blobs recorded by the server: the optimized derivative of the blob, the original the blob was derived from, and their
   thumbnails. Each related blob gets its own ban row with the same category.
3. Retains all reports for the banned hashes, without changing their dismissal state.

Banning an already banned hash updates its category, and its note when a new one is given. Removing a blob ban makes retained content available again and allows
the hash to be uploaded again. It does not restore deleted files. Direct blob bans include the related media family; user bans respect the chosen ownership
scope instead of expanding to other owners' derivatives.

Moderation → Banned blobs shows whether each banned blob is still stored. Administrators can permanently delete one retained file or all retained banned files.
Cleanup preserves the ban and reports. Storage failures preserve the database record so cleanup can be retried. Banned files are excluded from scheduled expiry
and ownerless pruning, including thumbnail cleanup.

### Enforcement

| Route                         | Behavior                                                                                                                                                    |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HEAD /upload`, `HEAD /media` | If `X-SHA-256` is a banned hash, respond **403**.                                                                                                           |
| `PUT /upload`                 | If the `X-SHA-256` header names a banned hash, reject before reading the body. Otherwise, after hashing, reject a banned hash and discard the written data. |
| `PUT /mirror`                 | If the requested hash is banned, reject before fetching. Check the downloaded hash again.                                                                   |
| `PUT /media`                  | Reject when the input hash or the optimized output hash is banned. A banned `X-SHA-256` is rejected before reading the body.                                |
| `GET`, `HEAD /:sha256`        | Banned blobs return 404 before conditional responses, ranges, storage access, or S3 redirects.                                                              |
| `GET /list/:pubkey`           | Banned blobs are excluded before pagination; banned thumbnails are omitted from generated thumbnail tags.                                                   |

Upload rejections use HTTP **403** with `X-Reason: blob is blocked`.

Details:

- `PUT /mirror`: the requested hash is the hash at the end of the URL path (Blossom blob URLs), otherwise the single `x` tag of the auth event. When neither
  identifies a hash, only the downloaded hash is checked.
- `PUT /media`: a generated thumbnail that is itself banned is not stored; the upload still succeeds without it.
- Retained bans enforce access through Blossom only. Direct access to public S3 buckets/CDNs bypasses Blossom: restrict those origins separately and purge
  cached copies to take them offline there. Previously downloaded copies cannot be revoked.
- Blob responses use `Cache-Control: public, no-cache` so new cached responses must revalidate and respect later bans. Old immutable cached responses need
  explicit cache invalidation or expiry.
- Each check is a single primary-key lookup in `banned_blobs`; pubkey checks are in memory.

## Data model

| Table            | Columns                                    |
| ---------------- | ------------------------------------------ |
| `banned_pubkeys` | `pubkey` PK, `reason`, `note`, `created`   |
| `banned_blobs`   | `sha256` PK, `category`, `note`, `created` |

Moderation SQL lives in `src/db/moderation/` (accessed through `ModerationDatabase`); the main-thread `ModerationService` (`src/moderation/service.ts`,
`runtime.moderation`) owns the operations and keeps banned pubkeys in memory.

## Admin API

Mounted under `/admin/api`, protected by the console's HTTP Basic Auth.

| Method and path                      | Description                                                                                                                        |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET /bans/pubkeys`                  | Paginated list of pubkey bans. `q` searches pubkey (hex or npub), reason, and note.                                                |
| `POST /bans/pubkeys`                 | Body `{ pubkey, reason?, note?, content?: "keep" \| "ban" \| "remove", scope?: "unique" \| "all" }`; defaults to `ban` + `unique`. |
| `GET /bans/pubkeys/:pubkey`          | Ban status of a pubkey (`ban` is null when not banned).                                                                            |
| `DELETE /bans/pubkeys/:pubkey`       | Lift a pubkey ban.                                                                                                                 |
| `GET /bans/blobs`                    | Paginated list of blob bans. `q` searches hash and note; `category` filters.                                                       |
| `POST /bans/blobs`                   | Body `{ sha256, category, note? }`. `sha256` may be a blob URL. Bans the blob and related derivatives without deleting files.      |
| `POST /bans/blobs/cleanup`           | Permanently delete all retained banned files, independently of filters; returns `{ success: true, deleted }`.                      |
| `DELETE /bans/blobs/:sha256/content` | Delete one stored banned file, retaining its ban and reports.                                                                      |
| `DELETE /bans/blobs/:sha256`         | Lift a blob ban.                                                                                                                   |
| `GET /moderation/blobs/:ref`         | Ban status of a hash or blob URL: `{ sha256, stored, ban }`.                                                                       |

`POST /bans/pubkeys` returns `{ pubkey, removedOwnership, deleted, banned, skipped, skippedCount }`. `skippedCount` is the number of blobs the scope left
available, and `skipped` lists the first 500 of them, owned blobs first. Each entry carries the `sha256`, its current `owners` sorted (including the banned
pubkey while it still owns the blob), the parent it is a generated `thumbnailOf` as stored before the ban was applied (`null` for ordinary blobs), and `owned`,
which is false when the entry is only a thumbnail of an affected parent. The ban does not change skipped blobs: `unique` leaves shared blobs to all owners, and
a thumbnail that has an owner or serves an unaffected parent stays in both scopes. `keep` and a ban that reaches everything report an empty `skipped` list and
`skippedCount` `0`.

Report moderation gains a `ban-blob` action (`POST /reports/:id/ban-blob`, optional body `{ category?, note? }`) alongside `dismiss` and `delete-blob`. The
category defaults to the report type when it is a ban category, otherwise `other`. The blob and user pages gain ban actions.

Reports survive content deletion, bans, and pruning. Dismissal marks a report as dismissed instead of deleting it. The Reports page shows all reports by
default, with independent status (`all`, `active`, `dismissed`) and blob availability (`all`, `stored`, `missing`) filters.

Administrators can explicitly delete reports using `POST /reports/cleanup` with `{ target: "missing" | "dismissed" }`. This action applies server-wide,
independently of list filters or selection, and returns `{ success: true, deleted }`. Missing-blob cleanup checks for absence from the blob database at deletion
time; dismissed cleanup deletes only dismissed reports. Neither action deletes blobs. Previously deleted reports cannot be recovered.

The legacy `removedOwnership` result field is retained as zero; actions now keep ownership or delete content, rather than dropping individual ownership rows.
