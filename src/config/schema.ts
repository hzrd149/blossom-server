import { z } from "zod";
import { StorageRuleSchema } from "../policy/rule-schema.ts";
import { parseCidr } from "../policy/cidr.ts";

export { type StorageRule, StorageRuleSchema } from "../policy/rule-schema.ts";

const LocalStorageSchema = z.object({
  dir: z
    .string()
    .default("./data/blobs")
    .describe(
      "Directory where blob files are stored. Created automatically if it does not exist.",
    ),
});

const S3StorageSchema = z.object({
  endpoint: z
    .string()
    .describe(
      "S3-compatible endpoint URL.",
    ),
  bucket: z.string().describe("Name of the S3 bucket to store blobs in."),
  accessKey: z.string().describe(
    "S3 access key ID. Use ${ENV_VAR} syntax to read from an environment variable.",
  ),
  secretKey: z.string().describe(
    "S3 secret access key. Use ${ENV_VAR} syntax to read from an environment variable.",
  ),
  region: z.string().optional().describe(
    'S3 region, e.g. "us-east-1". Optional for some providers.',
  ),
  publicURL: z
    .string()
    .optional()
    .describe(
      "If set, GET /:sha256 redirects to this URL prefix instead of proxying the object. The blob hash and extension are appended automatically.",
    ),
  tmpDir: z
    .string()
    .default("./data/s3-tmp")
    .describe(
      "Local directory used to buffer upload data before committing to S3. Must be on a filesystem with enough free space for the largest expected upload.",
    ),
});

const Nip05Schema = z.object({
  refreshIntervalMs: z
    .number()
    .int()
    .max(2_147_483_647, "Must be at most 2147483647 ms (~24.8 days), the largest delay setTimeout supports")
    .refine((v) => v === 0 || v >= 60_000, {
      message: "Must be 0 (fetch once at startup) or at least 60000 (1 minute)",
    })
    .default(600_000)
    .describe(
      "Minimum gap in milliseconds between the end of one NIP-05 refresh and the start of the next. Uses recursive setTimeout, so the next refresh begins only after the current one completes. " +
        "0 = fetch at startup (and when a domain is added through the admin console) and never refresh. Minimum otherwise: 60 000 ms. Default: 10 minutes.",
    ),
  timeoutMs: z
    .number()
    .int()
    .min(1000)
    .default(5000)
    .describe(
      "Timeout in milliseconds for a single https://<domain>/.well-known/nostr.json fetch. A timed-out or failed fetch keeps the previously fetched pubkeys. Default: 5 seconds.",
    ),
});

const StorageSchema = z.object({
  backend: z
    .enum(["local", "s3"])
    .default("local")
    .describe(
      'Storage backend: "local" writes blobs to the local filesystem; "s3" uses an S3-compatible object store.',
    ),
  local: LocalStorageSchema.optional().describe(
    'Local filesystem storage settings. Only used when backend is "local".',
  ),
  s3: S3StorageSchema.optional().describe(
    'S3-compatible object storage settings. Only used when backend is "s3".',
  ),
  rules: z
    .array(StorageRuleSchema)
    .default([
      { type: "image/*", expiration: "1 month" },
      { type: "video/*", expiration: "1 week" },
      { type: "*", expiration: "1 week" },
    ])
    .describe(
      "Ordered list of retention rules. Rules are evaluated in order; the first matching rule governs a blob's expiry. " +
        "Rules also act as an upload allowlist: blobs whose MIME type matches no rule are rejected with 415.",
    ),
  removeWhenNoOwners: z
    .boolean()
    .default(false)
    .describe(
      "When true, blobs with no owners are deleted during each prune cycle, regardless of expiry rules.",
    ),
  nip05: Nip05Schema.optional()
    .transform((v) => v ?? Nip05Schema.parse({}))
    .describe("NIP-05 domain allowlist refresh settings. Only used by rules that set nip05Domains."),
});

const UploadSchema = z.object({
  enabled: z
    .boolean()
    .default(true)
    .describe(
      "Enable the PUT /upload endpoint (BUD-02). Set to false to make the server read-only.",
    ),
  requireAuth: z
    .boolean()
    .default(true)
    .describe(
      "Require a valid BUD-11 Nostr auth event for uploads. When false, anonymous uploads are accepted.",
    ),
  maxSize: z
    .number()
    .int()
    .positive()
    .default(2 * 1024 * 1024 * 1024)
    .describe(
      "Maximum blob size in bytes. Enforced from the Content-Length header before any body bytes are read. Requests without Content-Length receive 411. Default: 2 GB.",
    ),
  workers: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe(
      "Number of upload worker threads. 0 = one per CPU core (navigator.hardwareConcurrency). When all workers are at capacity, uploads receive 503 — there is no queue.",
    ),
  maxJobsPerWorker: z
    .number()
    .int()
    .min(1)
    .default(4)
    .describe(
      "Maximum concurrent upload jobs per worker. Workers interleave jobs during I/O, so a single slow upload does not block others. Raise for many small/slow uploads; lower for large CPU-bound uploads.",
    ),
  throughputWindowMs: z
    .number()
    .int()
    .min(100)
    .default(1_000)
    .describe(
      "How often (ms) each worker reports its throughput to the pool. The pool uses this to route new uploads to the least-loaded worker. Lower = more responsive; higher = less overhead.",
    ),
  requirePubkeyInRule: z
    .boolean()
    .default(false)
    .describe(
      "When true, uploads are rejected unless the uploader's pubkey appears in at least one storage rule's pubkeys list. Enables closed/invite-only servers.",
    ),
  bodyIdleTimeout: z
    .number()
    .int()
    .min(0)
    .max(2_147_483_647, "Must be at most 2147483647 ms (~24.8 days), the largest delay setTimeout supports")
    .default(60_000)
    .describe(
      "Timeout in milliseconds without request-body data before an upload to PUT /upload or PUT /media is abandoned with 408 and its worker slot released. The timer resets on every chunk, so only a client that stops sending is cut. 0 = no timeout (not recommended). Default: 60 000 ms.",
    ),
});

const ImageOptimizeSchema = z.object({
  quality: z
    .number()
    .int()
    .min(0)
    .max(100)
    .default(90)
    .describe(
      "Output image quality, 0–100. Higher is better quality and larger file size.",
    ),
  progressive: z
    .boolean()
    .default(true)
    .describe(
      "Produce progressive JPEG or interlaced PNG for better streaming on slow connections. No effect when outputFormat is webp.",
    ),
  maxWidth: z
    .number()
    .int()
    .positive()
    .default(1920)
    .describe(
      "Maximum output width in pixels. Images wider than this are scaled down, preserving aspect ratio.",
    ),
  maxHeight: z
    .number()
    .int()
    .positive()
    .default(1080)
    .describe(
      "Maximum output height in pixels. Images taller than this are scaled down, preserving aspect ratio.",
    ),
  outputFormat: z
    .enum(["webp", "jpeg", "png"])
    .default("webp")
    .describe(
      'Output image format. "webp" offers the best compression for web delivery.',
    ),
  maintainAspectRatio: z
    .boolean()
    .default(true)
    .describe(
      "Preserve aspect ratio when resizing. When false, images are stretched to exactly maxWidth×maxHeight.",
    ),
  keepExif: z
    .boolean()
    .default(false)
    .describe(
      "Keep EXIF metadata in the output file. When false (default), all EXIF data is stripped — recommended for privacy.",
    ),
  fps: z
    .number()
    .int()
    .positive()
    .default(30)
    .describe(
      "Maximum frame rate for animated GIF output. Frames exceeding this rate are dropped.",
    ),
});

const ThumbnailSchema = z.object({
  enabled: z
    .boolean()
    .default(true)
    .describe(
      "Generate best-effort thumbnails for media uploads and include them as NIP-94 thumb tags.",
    ),
  quality: z
    .number()
    .int()
    .min(0)
    .max(100)
    .default(80)
    .describe(
      "Output thumbnail quality, 0-100. Higher is better quality and larger file size.",
    ),
  maxWidth: z
    .number()
    .int()
    .positive()
    .default(512)
    .describe("Maximum thumbnail width in pixels."),
  maxHeight: z
    .number()
    .int()
    .positive()
    .default(512)
    .describe("Maximum thumbnail height in pixels."),
  outputFormat: z
    .enum(["webp", "jpeg", "png"])
    .default("webp")
    .describe(
      'Thumbnail image format. "webp" offers good compression for web delivery.',
    ),
  videoSeek: z
    .number()
    .min(0)
    .default(1)
    .describe(
      "Timestamp in seconds to seek to when extracting a video thumbnail frame.",
    ),
});

/** Valid codec combinations keyed by container format. */
const VIDEO_CODEC_FOR_FORMAT = {
  mp4: ["libx264", "libx265"],
  mkv: ["libx264", "libx265"],
  webm: ["vp8", "vp9"],
} as const;

const AUDIO_CODEC_FOR_FORMAT = {
  mp4: ["aac", "mp3"],
  mkv: ["aac", "mp3"],
  webm: ["vorbis", "opus"],
} as const;

const VideoOptimizeSchema = z
  .object({
    quality: z
      .number()
      .int()
      .min(0)
      .max(100)
      .default(90)
      .describe(
        "Output video quality, 0–100, mapped to a CRF value. 100 = CRF 0 (lossless); 0 = CRF 51 (lowest quality).",
      ),
    maxHeight: z
      .number()
      .int()
      .positive()
      .default(1080)
      .describe(
        "Maximum output height in pixels. Width is scaled proportionally. Uses ffmpeg fit-inside scaling.",
      ),
    maxFps: z
      .number()
      .int()
      .positive()
      .default(30)
      .describe(
        "Maximum output frame rate. Frames above this threshold are dropped.",
      ),
    format: z
      .enum(["mp4", "webm", "mkv"])
      .default("mp4")
      .describe(
        'Output container format. "mp4" is the most widely compatible; "webm" is preferred for web delivery.',
      ),
    audioCodec: z
      .enum(["aac", "mp3", "vorbis", "opus"])
      .default("aac")
      .describe(
        'Audio codec. Must be compatible with the chosen format. mp4/mkv: "aac" (default), "mp3". webm: "opus" (default), "vorbis".',
      ),
    videoCodec: z
      .enum(["libx264", "libx265", "vp8", "vp9"])
      .default("libx264")
      .describe(
        'Video codec. Must be compatible with the chosen format. mp4/mkv: "libx264" (default), "libx265". webm: "vp9" (default), "vp8".',
      ),
    keepMetadata: z.boolean().default(false).describe(
      "Keep source video metadata and chapters during transcoding. Encoder/container tags may still be written when false.",
    ),
  })
  .superRefine((v, ctx) => {
    const validVideo = VIDEO_CODEC_FOR_FORMAT[v.format] as readonly string[];
    if (!validVideo.includes(v.videoCodec)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["videoCodec"],
        message: `videoCodec "${v.videoCodec}" is not compatible with format "${v.format}". Valid codecs: ${
          validVideo.join(
            ", ",
          )
        }.`,
      });
    }
    const validAudio = AUDIO_CODEC_FOR_FORMAT[v.format] as readonly string[];
    if (!validAudio.includes(v.audioCodec)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["audioCodec"],
        message: `audioCodec "${v.audioCodec}" is not compatible with format "${v.format}". Valid codecs: ${
          validAudio.join(
            ", ",
          )
        }.`,
      });
    }
  });

const MediaSchema = z.object({
  optimizeByDefault: z.boolean().default(false).describe(
    "Pre-select Optimize media on the landing uploader when media is enabled. Users can opt out; API uploads are unaffected.",
  ),
  enabled: z
    .boolean()
    .default(false)
    .describe(
      "Enable the PUT /media endpoint (BUD-05). Clients upload an image or video; the server optimises it, stores the result, and returns the optimised blob's hash and URL. Requires ffmpeg on the host for video.",
    ),
  requireAuth: z.boolean().default(true).describe(
    "Require a valid BUD-11 Nostr auth event for media uploads.",
  ),
  requirePubkeyInRule: z
    .boolean()
    .default(true)
    .describe(
      "When true, media uploads are rejected unless the uploader's pubkey appears in a matching storage rule's pubkeys list.",
    ),
  maxSize: z
    .number()
    .int()
    .positive()
    .default(1024 * 1024 * 1024)
    .describe(
      "Maximum input file size in bytes before reading the body. Default: 1 GB.",
    ),
  tmpDir: z
    .string()
    .default("./data/media-tmp")
    .describe(
      "Local directory used for optimized media and thumbnail temp files before committing them to the configured storage backend.",
    ),
  image: ImageOptimizeSchema.optional()
    .transform((v) => v ?? ImageOptimizeSchema.parse({}))
    .describe("Image optimisation settings."),
  video: VideoOptimizeSchema.optional()
    .transform((v) => v ?? VideoOptimizeSchema.parse({}))
    .describe("Video transcoding settings."),
  thumbnail: ThumbnailSchema.optional()
    .transform((v) => v ?? ThumbnailSchema.parse({}))
    .describe("Best-effort thumbnail generation settings."),
});

const MirrorSchema = z
  .object({
    enabled: z
      .boolean()
      .default(true)
      .describe(
        "Enable the PUT /mirror endpoint (BUD-04). Allows clients to request the server fetch and store a blob from a remote URL.",
      ),
    requireAuth: z.boolean().default(true).describe(
      "Require a valid BUD-11 Nostr auth event for mirror requests.",
    ),
    /**
     * @deprecated Use connectTimeout instead. Kept for backwards compatibility
     * — if present and connectTimeout is absent, its value seeds connectTimeout.
     */
    fetchTimeout: z.number().int().min(0).optional().describe(
      "Deprecated. Use connectTimeout instead.",
    ),
    connectTimeout: z
      .number()
      .int()
      .min(0)
      .default(30_000)
      .describe(
        "Timeout in milliseconds to establish the connection and receive response headers from the origin server. 0 = no timeout. Does not apply to body streaming — use bodyIdleTimeout and bodyTimeout for that. Default: 30 000 ms.",
      ),
    bodyIdleTimeout: z
      .number()
      .int()
      .min(0)
      .max(2_147_483_647, "Must be at most 2147483647 ms (~24.8 days), the largest delay setTimeout supports")
      .default(60_000)
      .describe(
        "Timeout in milliseconds without any body data from the origin server before the mirror is abandoned with 502. The timer resets on every chunk, so a slow but steady origin is never cut. 0 = no timeout (not recommended: a stalled origin then holds an upload worker slot indefinitely). Default: 60 000 ms.",
      ),
    bodyTimeout: z
      .number()
      .int()
      .min(0)
      .max(2_147_483_647, "Must be at most 2147483647 ms (~24.8 days), the largest delay setTimeout supports")
      .default(0)
      .describe(
        "Timeout in milliseconds for the entire body transfer from the origin server after headers have been received, however much progress it makes. 0 = no total limit (default); the transfer is still cut when no data arrives for bodyIdleTimeout ms. Set a value only if you need a hard cap on total mirror duration.",
      ),
  })
  .transform((v) => {
    // Back-compat: if the deprecated fetchTimeout is present and connectTimeout
    // was not explicitly set, promote fetchTimeout → connectTimeout.
    if (v.fetchTimeout !== undefined) {
      const { fetchTimeout, ...rest } = v;
      return { ...rest, connectTimeout: rest.connectTimeout ?? fetchTimeout };
    }
    return v;
  });

const DeleteSchema = z.object({
  requireAuth: z
    .boolean()
    .default(true)
    .describe(
      "Require a valid BUD-11 Nostr auth event to delete blobs. When false, any client may delete any blob.",
    ),
});

const ListSchema = z.object({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      "Enable the GET /list/:pubkey endpoint (BUD-02). Disabled by default — the BUD-02 spec marks this endpoint as optional and unrecommended.",
    ),
  requireAuth: z
    .boolean()
    .default(false)
    .describe(
      "Require a valid BUD-11 Nostr auth event to list blobs. When false, anonymous listing is accepted.",
    ),
  allowListOthers: z
    .boolean()
    .default(true)
    .describe(
      "Allow an authenticated user to list blobs belonging to a different pubkey. When false, a user may only list their own blobs.",
    ),
});

const LandingSchema = z.object({
  enabled: z
    .boolean()
    .default(true)
    .describe(
      "Enable the server-rendered landing page at GET /. Shows server info and stats.",
    ),
  title: z.string().default("Blossom Server").describe(
    "Page title displayed in <title> and <h1> on the landing page.",
  ),
  showStats: z.boolean().default(true).describe(
    "Show the blob count, storage used, and 24h uploads on the landing page.",
  ),
});

const ReportSchema = z.object({
  enabled: z
    .boolean()
    .default(true)
    .describe(
      "Enable the PUT /report endpoint (BUD-09). Clients submit NIP-56 kind:1984 report events to flag blobs for operator review.",
    ),
});

const NetworkSchema = z.object({
  trustedProxies: z
    .array(z.string().refine((v) => parseCidr(v) !== null, { message: "Expected an IP address or CIDR range" }))
    .default([])
    .describe(
      "Reverse proxies (IPs or CIDR ranges) whose client IP header is trusted. When empty, the socket peer address is always used as the client IP.",
    ),
  clientIpHeader: z
    .enum(["x-forwarded-for", "x-real-ip", "cf-connecting-ip", "forwarded"])
    .default("x-forwarded-for")
    .describe(
      "Header carrying the client IP when the request arrives from a trusted proxy. For X-Forwarded-For and Forwarded, the right-most untrusted hop is used.",
    ),
});

const DashboardSchema = z.object({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      "Enable the admin console at /admin and the management API at /admin/api. Protected by HTTP Basic Auth.",
    ),
  username: z.string().default("admin").describe(
    "HTTP Basic Auth username for the admin dashboard.",
  ),
  password: z
    .string()
    .default("")
    .describe(
      "HTTP Basic Auth password. If blank, a random password is generated on startup and logged to stdout.",
    ),
});

const PruneSchema = z.object({
  initialDelayMs: z
    .number()
    .int()
    .min(0)
    .default(60_000)
    .describe(
      "Delay in milliseconds before the first prune run after server startup. Default: 60 seconds.",
    ),
  intervalMs: z
    .number()
    .int()
    .min(1000)
    .default(30_000)
    .describe(
      "Minimum gap in milliseconds between the end of one prune run and the start of the next. Uses recursive setTimeout, so the next run begins only after the current one completes. Default: 30 seconds.",
    ),
  batchSize: z
    .number()
    .int()
    .min(1)
    .default(1000)
    .describe(
      "Maximum blobs examined per rule per prune cycle. Bounds the cost of a cycle by configuration rather than by the size of the store; any remainder is picked up on the next cycle. Default: 1000.",
    ),
});

export const DatabaseSchema = z.object({
  path: z
    .string()
    .default("data/sqlite.db")
    .describe(
      "Path to the local SQLite database file. Ignored when url is set.",
    ),
  url: z
    .string()
    .optional()
    .describe(
      'Remote libSQL / Turso URL, e.g. "libsql://your-db.turso.io" for Turso cloud or "http://localhost:8080" for a local sqld container. When set, path is ignored.',
    ),
  authToken: z.string().optional().describe(
    "Auth token for Turso cloud. Not required for a local sqld container.",
  ),
});

export type DatabaseConfig = z.infer<typeof DatabaseSchema>;

export const ConfigSchema = z
  .object({
    publicDomain: z
      .string()
      .default("")
      .describe(
        'The bare domain name this server is publicly reachable at, e.g. "cdn.example.com". ' +
          "Used to build blob descriptor URLs and to validate the BUD-11 'server' tag in auth events. " +
          "Defaults to the Host header of the incoming request. Useful behind a reverse proxy. " +
          "Do NOT include a protocol scheme (https://) — bare hostname only.",
      ),
    // Deprecated: use the "database" section instead.
    // If "database" is absent this value seeds database.path.
    databasePath: z.string().optional().describe(
      "Deprecated. Use the database.path field instead.",
    ),
    database: DatabaseSchema.optional().describe(
      "Database connection settings.",
    ),
    host: z
      .string()
      .default("0.0.0.0")
      .describe(
        'Interface/hostname to bind the HTTP server to. Use "0.0.0.0" to accept connections on all IPv4 interfaces.',
      ),
    port: z.number().int().min(1).max(65535).default(3000).describe(
      "TCP port to listen on.",
    ),
    metrics: z.object({
      inventoryIntervalMs: z.number().int().min(1000).default(60000),
      enabled: z.boolean().default(false),
      host: z.string().min(1).default("127.0.0.1"),
      port: z.number().int().min(1).max(65535).default(3001),
    }).prefault({}).describe("Private Prometheus listener. Has no authentication; bind to a trusted interface."),
    storage: StorageSchema.optional()
      .transform((v) => v ?? StorageSchema.parse({}))
      .describe("Blob storage configuration."),
    upload: UploadSchema.optional()
      .transform((v) => v ?? UploadSchema.parse({}))
      .describe("Upload endpoint settings (BUD-02 / BUD-06)."),
    mirror: MirrorSchema.optional()
      .transform((v) => v ?? MirrorSchema.parse({}))
      .describe("Mirror endpoint settings (BUD-04)."),
    delete: DeleteSchema.optional()
      .transform((v) => v ?? DeleteSchema.parse({}))
      .describe("Delete endpoint settings (BUD-02)."),
    list: ListSchema.optional()
      .transform((v) => v ?? ListSchema.parse({}))
      .describe("List endpoint settings (BUD-02). Disabled by default."),
    landing: LandingSchema.optional()
      .transform((v) => v ?? LandingSchema.parse({}))
      .describe("Landing page settings."),
    media: MediaSchema.optional()
      .transform((v) => v ?? MediaSchema.parse({}))
      .describe("Media optimisation endpoint settings (BUD-05)."),
    prune: PruneSchema.optional()
      .transform((v) => v ?? PruneSchema.parse({}))
      .describe(
        "Prune loop timing settings. The prune loop deletes expired blobs according to storage.rules.",
      ),
    network: NetworkSchema.optional()
      .transform((v) => v ?? NetworkSchema.parse({}))
      .describe("Client network settings: trusted reverse proxies and client IP header."),
    dashboard: DashboardSchema.optional()
      .transform((v) => v ?? DashboardSchema.parse({}))
      .describe("Admin dashboard and API settings."),
    report: ReportSchema.optional()
      .transform((v) => v ?? ReportSchema.parse({}))
      .describe("Blob report endpoint settings (BUD-09)."),
  })
  .transform((raw) => {
    // Merge deprecated databasePath into the database section.
    // Priority: database.path > databasePath > default "data/sqlite.db"
    const database = DatabaseSchema.parse({
      ...raw.database,
      ...(raw.database?.path === undefined && raw.databasePath !== undefined ? { path: raw.databasePath } : {}),
    });
    const { databasePath: _dropped, ...rest } = raw;
    return { ...rest, database };
  });

export type Config = z.infer<typeof ConfigSchema>;
export type NetworkConfig = z.infer<typeof NetworkSchema>;
export type ReportConfig = z.infer<typeof ReportSchema>;
export type ImageOptimizeConfig = z.infer<typeof ImageOptimizeSchema>;
export type VideoOptimizeConfig = z.infer<typeof VideoOptimizeSchema>;
export type ThumbnailConfig = z.infer<typeof ThumbnailSchema>;
export type MediaConfig = z.infer<typeof MediaSchema>;
