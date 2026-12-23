# blossom-server

## 6.5.2 - 2026-12-23

### Patch Changes

- Keep a blob's last-access time from moving backwards when another owner re-uploads or mirrors it through `PUT /upload`, `PUT /mirror`, or `PUT /media`, so
  `basis: accessed` retention rules no longer prune recently read blobs.
- Require `PUT /upload` with `X-SHA-256` to send the blob's bytes before granting ownership of a stored blob, answering `409` when the body's size or hash does
  not match, and stop granting ownership of generated thumbnails.
- `DELETE /:sha256` no longer removes a generated media thumbnail's file while its parent blob is still stored; thumbnails are removed together with their
  parent, as documented.
- Store a blob's bytes once per SHA-256: re-uploading them through `PUT /upload` or `/media` with a different `Content-Type` no longer leaves a second file that
  `DELETE`, pruning, and moderation cannot remove, answers `200` with the stored descriptor, and a reused thumbnail's `thumb` URL now carries the stored type.
- Report the shared blobs and thumbnails that a `unique` admin user ban leaves available, with their owners, in the `POST /admin/api/bans/pubkeys` result and
  the ban dialog, so co-owners added by any key cannot silently keep content online.
- Delete a blob's unused generated thumbnails with admin blob deletion and user-content deletion (`DELETE /admin/api/blobs/:sha256`,
  `DELETE /admin/api/users/:pubkey`).
- Cut a `PUT /mirror` whose origin sends no data for `mirror.bodyIdleTimeout` (new, default 60 s) or exceeds `mirror.bodyTimeout`, end a mirror whose client
  disconnects, and abandon a `PUT /upload` or `PUT /media` body stalled for `upload.bodyIdleTimeout` (new, default 60 s) with `408`, so none of them holds an
  upload worker slot for as long as its connection stays open.
- Keep a blob that was read or re-uploaded after the retention scan selected it, and stop a simultaneous `DELETE` or prune from leaving a blob record without
  its file during `PUT /mirror` and `PUT /media`.

## 6.5.1 - 2026-12-21

### Patch Changes

- Retain admin reports after dismissal and blob removal, with status, availability, reporter, and owner filters, profile links to filtered views, and explicit
  cleanup for dismissed reports or missing blobs.
- Default admin user bans to taking uniquely owned content offline, with independent keep/ban/remove and unique/all ownership controls, retained banned-file
  cleanup in Moderation, and revalidated blob downloads so later bans block cached responses.
- Pin the Docker runtime to Deno 2.9.9 on Debian for the V8 JSON parser security fix ([#81](https://github.com/hzrd149/blossom-server/pull/81)).
- Allow Nix users to override the Deno runtime through the `blossom-server` package.

## 6.5.0 - 2026-11-21

### Minor Changes

- Strip source metadata and chapters from new `/media` video transcodes unless `media.video.keepMetadata` is enabled.
- Add `media.optimizeByDefault` to pre-select optimization in the landing uploader.
- Add MIME-prefix filtering with `?type=` on `GET /list/:pubkey`, treating untyped uploads as `application/octet-stream`.
- Replace `/admin` with a console featuring content previews, bulk deletion, Nostr profiles, report moderation, and global search.
- Add an admin rule builder with upload checks and pruning controls, preserving YAML comments and hot-reloading `storage.rules`, with config export for
  read-only files.
- Add optional `enabled` and `note` fields to storage rules.
- Add admin pubkey and blob bans to block uploads, mirrors, and reports from banned users and delete and prevent re-uploading banned blobs.
- Add `nip05Domains` storage allowlists, refreshed from domain Nostr directories every `storage.nip05.refreshIntervalMs`.
- Add storage rule `basis: uploaded` to expire blobs a fixed time after upload instead of after last access.
- Add `network.trustedProxies` and `network.clientIpHeader` to resolve client IPs behind reverse proxies.
- Add opt-in Prometheus `metrics` for HTTP, storage, workers, and pruning, plus a Docker Compose `monitoring` profile.

### Patch Changes

- Improve landing upload and mirror throughput with bounded concurrency, batched authorization, and progress preserved across uploader tabs.
- Bound media processing resources and video subprocess execution on `/media`, `/upload`, and `/mirror` (#75).
- Fix MIME detection hangs on malformed ASF uploads by upgrading `file-type` to v22 (GHSA-5v7r-6r5c-r473).
- Reject fractional and unsafe BUD-11 `created_at` timestamps with HTTP 400 (#73).
- Restore S3 `publicURL` redirects for blob downloads, including Range requests, instead of returning 404 (#68).
- Keep blob records until storage deletion succeeds so failed prune deletions are retried (#33).
- Reject cross-site admin mutations and throttle failed `/admin` logins per IP with exponential backoff (#74).
- Revalidate the landing page and public assets so browsers receive updates after deployment.

## 6.4.2 - 2026-11-06

### Minor Changes

- Add the `landing.showStats` option to hide the "Server Stats" section of the landing page; contributed by [@nogringo](https://github.com/nogringo) in
  [#70](https://github.com/hzrd149/blossom-server/pull/70).

### Patch Changes

- Fix the `docker-compose.yml` health check, which always marked the container unhealthy because the image has no `wget`. It now probes with Deno and also
  passes when the landing page is disabled; contributed by [@nogringo](https://github.com/nogringo) in [#69](https://github.com/hzrd149/blossom-server/pull/69).
- Fix the landing page showing two nested scrollbars by disabling the window.nostr.js page overflow style injection.

## 6.4.1 - 2026-10-06

### Patch Changes

- Omit query strings from paired access logs while preserving encoded paths, request methods, response status, timing, and error context; contributed by
  [@mptfire](https://github.com/mptfire) in [#64](https://github.com/hzrd149/blossom-server/pull/64).
- Honor weak `If-None-Match` validators and validator lists while preserving strong emitted ETags and conditional security/cache headers.
- Serve stored HTML, XML-derived, and `multipart/x-mixed-replace` blobs as attachments and add `nosniff` to successful blob responses while keeping ordinary
  media inline; contributed by [@mptfire](https://github.com/mptfire) in [#63](https://github.com/hzrd149/blossom-server/pull/63).
- Strictly validate BUD-11 expiration integers and require matching blob-hash scope for protected upload and delete operations; contributed by
  [@mptfire](https://github.com/mptfire) in [#62](https://github.com/hzrd149/blossom-server/pull/62).
- Reject malformed blob and static-asset paths before unnecessary filesystem access, including conservative filesystem byte bounds, while retaining bounded
  cosmetic blob extensions; contributed by [@mptfire](https://github.com/mptfire) in [#54](https://github.com/hzrd149/blossom-server/pull/54).
- Reject multipart and URL-encoded envelopes before authentication or upload processing so only raw blob bytes reach `/upload` and `/media`; contributed by
  [@mptfire](https://github.com/mptfire) in [#53](https://github.com/hzrd149/blossom-server/pull/53).

## 6.4.0

### Minor Changes

- Add an independent `media.requirePubkeyInRule` setting, enabled by default, with a warned compatibility fallback for existing media configurations.
- Add opt-in strict config loading through `BLOSSOM_REQUIRE_CONFIG`, enabled by default in the Docker Compose example and NixOS module.
- Allow landing-page uploads and mirrors without signing in first by generating a persistent browser-local Nostr identity. Add controls to back up the local
  secret key, sign in with a NIP-07 or NIP-46 signer, and safely switch or sign out of identities.

### Patch Changes

- Recover stale media derivative mappings by re-optimizing the uploaded file and replacing the dangling mapping.
- Avoid a mirror deduplication race by confirming the existing blob record before discarding staged data.
- Allow the blob API to start with a warning when compiled UI styles are missing instead of refusing startup.
- Compile, package, and serve the landing and admin Tailwind stylesheet locally instead of loading Tailwind's development CDN at runtime.
- Upgrade Applesauce dependencies to 6.2 and adapt admin Nostr profile loading to the updated profile model.
- Add deterministic Nix rebuild validation for dependencies, the landing-page bundle, and the final server package.
- Add a `deno task update:nix-hashes` command that refreshes stale fixed-output hashes and verifies the resulting Nix builds.
- Run Deno tests on pushes and pull requests, verify multi-architecture Docker builds on non-`master` branches, and limit image publishing to `master` and
  release tags.
- Bound expiry and ownerless pruning with cursor-based batches while preserving ordered first-match retention rules and allowing later blobs to progress past
  deletion failures.
- Reject mirror requests from pubkeys absent from every storage-rule allowlist before fetching the remote origin.
- Enforce configured upload and media size limits against streamed bytes, even when clients or mirror origins underreport `Content-Length`.
- Harden mirror fetching against SSRF through DNS-resolved local addresses, IPv6 address variants, and redirect destinations.

## 6.3.1

### Patch Changes

- Clamp blob range requests that end past EOF instead of returning 416.
- Update the Nix package to use the upstream deno2nix dependency hashing fix.

## 6.3.0

### Minor Changes

- Add reproducible Nix flake packaging with a development shell, package build, app wrapper, and CI flake checks.
- Add a configurable media temporary directory and make local storage commits work across filesystems.
- Clean up scanner-reported AI slop and lint findings without changing runtime behavior.

## 6.2.1

### Patch Changes

- Drain request bodies on `/upload` dedup hits instead of cancelling them so large re-uploads can receive the successful 200 response reliably.

## 6.2.0

### Minor Changes

- Add NIP-94 file metadata tags to blob descriptors returned by `/upload`, `/mirror`, `/media`, and `/list/:pubkey`, including `url`, `m`, `x`, `size`, optional
  `dim`, and transformed-media `ox` tags.
- Persist NIP-94 metadata with blob records so descriptors can preserve derived metadata across deduped uploads and list responses.
- Add best-effort media thumbnail generation for `/media` uploads. Thumbnails are generated for images and videos when possible, returned as NIP-94 `thumb`
  tags, stored as ownerless blobs, and kept tied to their parent media blob for prune/delete cleanup.

## 6.1.5

### Patch Changes

- `HEAD /upload` now returns **200** when the upload would be accepted (was 204). The 204 status code is no longer used on the HEAD endpoint.

## 6.1.4

### Patch Changes

- Honor `X-Forwarded-Proto` (and RFC 7239 `Forwarded`) when building blob descriptor URLs so `url` fields use `https://` when the original client request was
  HTTPS through a TLS-terminating reverse proxy

## 6.1.3

### Patch Changes

- Replace landing-page WebCrypto hashing with `@noble/hashes` and remove `crypto.randomUUID()` usage so the client works better on insecure origins
- Add `window.nostr.js` to the landing bundle to provide a NIP-46 fallback when no NIP-07 browser extension is installed
- Stop runtime client bundling, document the prebuilt `public/client.js` requirement, and serve the entire `public/` directory through Hono static middleware

## 6.1.1

### Patch Changes

- Fix bug with auth event validation errors not being passed through to the client

## 6.1.0

### Minor Changes

- More specific HTTP status codes across endpoints:
  - `PUT /upload` returns **201** for newly created blobs
  - `HEAD /upload` return **204** when the upload would be accepted **200** when the blob already exists
  - `DELETE /:sha256` returns **204** on success
  - Upload and media endpoints return **409** on SHA-256 hash mismatch (was 400)
  - `/media` optimization failures return **422** (was 500)
- `HEAD /media` now checks `X-Content-Length` (413) and `X-Content-Type` (415) before accepting the upload stream
- Landing page upload and mirror UI now preflights, retries on 429/503, and shows user-friendly status messages

## 6.0.3

### Patch Changes

- Return full blob URLs using the incoming request protocol when `publicDomain` is configured
- Add end-to-end coverage that validates returned blob descriptor URLs are absolute valid URLs

## 6.0.2

### Patch Changes

- Correct image rotation in optimization method

## 6.0.0

Complete rewrite of the server in Deno.

### Major Changes

- Removed upstream discovery mechanism
- List endpoint disabled by default
- Added worker pool for uploads
- Replaced React Admin SPA with Hono JSX server-rendered dashboard
- Added auto-migration from legacy Node.js blossom-server database
- Implement BUD-09 blob reports with admin UI

## 5.2.0

### Minor Changes

- 194d4a4: Allow auth tokens to be used multiple times
- 3db7d86: Add variable interpolation in config

## 5.1.2

### Patch Changes

- 029f80a: Fix bug in upload UI

## 5.1.1

### Patch Changes

- 91919ce: Fix broken media upload on home page

## 5.1.0

### Minor Changes

- ed1904d: Update cleanup cron to remove blobs without owners if enabled

### Patch Changes

- 53a9099: Fix typo in /mirror endpoint
- ed1904d: Throw 404 when blob is not found on DELETE /<sha256>

## 5.0.0

### Major Changes

- 7045928: Require "media" auth event on /media endpoint

### Patch Changes

- c9d905b: Fix s3 storage implementation not listing all objects

## 4.7.0

### Minor Changes

- b02c83e: Add /media endpoint

### Patch Changes

- 42ac907: Fix occasional upload failures

## 4.6.0

### Minor Changes

- 19fc126: Support range requests

### Patch Changes

- 6b6d953: Fix bug with upload size being set to 0

## 4.5.0

### Minor Changes

- 575ceaa: Use node 22
- c267585: Remove old database.json migration
- ad7341c: Return X-Reason header for all errors

### Patch Changes

- c267585: Support reverse proxy headers

## 4.4.1

### Patch Changes

- 12d21c1: Add BLOSSOM_CONFIG env variable
- da68352: Fix crash from upload race condition

## 4.4.0

### Minor Changes

- af5d4c6: Add support for BUD-06 HEAD /upload endpoint
- af5d4c6: Support auth events with multiple `x` tags

### Patch Changes

- 7908d09: Bump dependencies

## 4.3.2

### Patch Changes

- 4f6080a: Fix uncaught error when fetching blob from HTTP

## 4.3.1

### Patch Changes

- Fix bug with some browsers setting incorrect mime type for .m3u8
- 8096b37: Expand S3 Storage options

## 4.3.0

### Minor Changes

- 6749892: Add `useSSL` and `region` options for s3 storage

## 4.2.0

### Minor Changes

- Add `removeWhenNoOwners` option to config
- Add window.nostr.js to landing page

## 4.1.1

### Patch Changes

- Fix typo in /upload endpoint

## 4.1.0

### Minor Changes

- Add /mirror endpoint
- Add mirror page to UI

## 4.0.1

### Patch Changes

- Replace websocket-polyfill package

## 4.0.0

### Major Changes

- Require "x" tag with sha256 hash on uploads

### Minor Changes

- Rebuild landing page with tailwind and lit

## 3.0.0

### Major Changes

- Rename "created" field to "uploaded" on blobs

### Minor Changes

- Support "since" and "until" on /list endpoint

## 2.1.2

### Patch Changes

- 7520055: Add default for publicDomain option
- 7520055: Change default local blob directory
- 7520055: Fix bug with unowned blobs in dashboard

## 2.1.1

### Patch Changes

- Create data directory if it does not exist

## 2.1.0

### Minor Changes

- Add blob details page with preview

## 2.0.0

### Major Changes

- Add simple admin dashboard

### Patch Changes

- Fix bug with app crashing when config fields missing

## 1.1.1

### Patch Changes

- Fix docker image
- Fix expiration in auth events for index.html
