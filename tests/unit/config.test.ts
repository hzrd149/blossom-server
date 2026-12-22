import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { loadConfig, loadConfigStrict, MissingConfigError } from "../../src/config/loader.ts";
import { ConfigSchema, StorageRuleSchema } from "../../src/config/schema.ts";

Deno.test("StorageRuleSchema accepts legacy rules and validates optional basis", () => {
  const rule = { type: "*", expiration: "1 week" };
  assertEquals(StorageRuleSchema.parse(rule), rule);
  for (const basis of ["accessed", "uploaded"] as const) {
    assertEquals(StorageRuleSchema.parse({ ...rule, basis }), { ...rule, basis });
  }
  assertEquals(StorageRuleSchema.safeParse({ ...rule, basis: "created" }).success, false);
});

Deno.test("ConfigSchema: media thumbnail defaults are enabled", () => {
  const config = ConfigSchema.parse({ media: { enabled: true } });

  assertEquals(config.media.requirePubkeyInRule, true);
  assertEquals(config.media.tmpDir, "./data/media-tmp");
  assertEquals(config.media.thumbnail.enabled, true);
  assertEquals(config.media.thumbnail.maxWidth, 512);
  assertEquals(config.media.thumbnail.maxHeight, 512);
  assertEquals(config.media.thumbnail.quality, 80);
  assertEquals(config.media.thumbnail.outputFormat, "webp");
  assertEquals(config.media.thumbnail.videoSeek, 1);
});

Deno.test("ConfigSchema: media pubkey rule requirement can be disabled", () => {
  const config = ConfigSchema.parse({
    media: { requirePubkeyInRule: false },
  });

  assertEquals(config.media.requirePubkeyInRule, false);
});

Deno.test("ConfigSchema: video metadata copying and landing optimization preset default off", () => {
  for (const input of [{}, { media: {} }, { media: { enabled: true } }]) {
    const { media } = ConfigSchema.parse(input);
    assertEquals(media.video.keepMetadata, false);
    assertEquals(media.optimizeByDefault, false);
  }
  const { media } = ConfigSchema.parse({
    media: { optimizeByDefault: true, video: { keepMetadata: true } },
  });
  assertEquals(media.optimizeByDefault, true);
  assertEquals(media.video.keepMetadata, true);
  assertEquals(ConfigSchema.safeParse({ media: { optimizeByDefault: "true" } }).success, false);
  assertEquals(ConfigSchema.safeParse({ media: { video: { keepMetadata: "true" } } }).success, false);
});

Deno.test("ConfigSchema: landing stats are shown by default and can be hidden", () => {
  assertEquals(ConfigSchema.parse({}).landing.showStats, true);
  assertEquals(ConfigSchema.parse({ landing: { showStats: false } }).landing.showStats, false);
});

Deno.test("loadConfig: legacy media config inherits upload pubkey setting", async () => {
  const dir = await Deno.makeTempDir();
  const configPath = join(dir, "config.yml");
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));

  try {
    await Deno.writeTextFile(
      configPath,
      "upload:\n  requirePubkeyInRule: false\nmedia:\n  enabled: true\n",
    );
    const inheritedFalse = await loadConfig(configPath);
    assertEquals(inheritedFalse.media.requirePubkeyInRule, false);

    await Deno.writeTextFile(
      configPath,
      "upload:\n  requirePubkeyInRule: true\nmedia:\n  enabled: true\n",
    );
    const inheritedTrue = await loadConfig(configPath);
    assertEquals(inheritedTrue.media.requirePubkeyInRule, true);

    await Deno.writeTextFile(
      configPath,
      "upload:\n  requirePubkeyInRule: true\nmedia:\n  requirePubkeyInRule: false\n",
    );
    const explicitMediaSetting = await loadConfig(configPath);
    assertEquals(explicitMediaSetting.media.requirePubkeyInRule, false);

    assertEquals(warnings.length, 2);
    assertEquals(
      warnings.every((warning) =>
        warning.includes(
          "falling back to upload.requirePubkeyInRule for backward compatibility",
        )
      ),
      true,
    );
  } finally {
    console.warn = originalWarn;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadConfig: directory config path uses defaults", async () => {
  const dir = await Deno.makeTempDir();
  const configPath = join(dir, "config.yml");
  const previous = Deno.env.get("BLOSSOM_REQUIRE_CONFIG");

  try {
    Deno.env.delete("BLOSSOM_REQUIRE_CONFIG");
    await Deno.mkdir(configPath);

    const config = await loadConfig(configPath);

    assertEquals(config.host, "0.0.0.0");
    assertEquals(config.port, 3000);
    assertEquals(config.database.path, "data/sqlite.db");
  } finally {
    if (previous !== undefined) Deno.env.set("BLOSSOM_REQUIRE_CONFIG", previous);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadConfigStrict: environment enables strict mode for a missing file", async () => {
  const dir = await Deno.makeTempDir();
  const previous = Deno.env.get("BLOSSOM_REQUIRE_CONFIG");

  try {
    Deno.env.set("BLOSSOM_REQUIRE_CONFIG", "1");
    await assertRejects(
      () => loadConfigStrict(join(dir, "missing.yml")),
      MissingConfigError,
      "not found",
    );
  } finally {
    if (previous === undefined) Deno.env.delete("BLOSSOM_REQUIRE_CONFIG");
    else Deno.env.set("BLOSSOM_REQUIRE_CONFIG", previous);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadConfigStrict: throws MissingConfigError for directory path in strict mode", async () => {
  const dir = await Deno.makeTempDir();
  const configPath = join(dir, "config.yml");

  try {
    await Deno.mkdir(configPath);

    await assertRejects(
      () => loadConfigStrict(configPath, true),
      MissingConfigError,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadConfigStrict: lenient mode still falls back to defaults", async () => {
  const dir = await Deno.makeTempDir();

  try {
    const config = await loadConfigStrict(join(dir, "missing.yml"), false);
    assertEquals(config.host, "0.0.0.0");
    assertEquals(config.port, 3000);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadConfigStrict: valid file loads identically in strict mode", async () => {
  const dir = await Deno.makeTempDir();
  const configPath = join(dir, "config.yml");

  try {
    await Deno.writeTextFile(configPath, "port: 3001\n");

    const config = await loadConfigStrict(configPath, true);
    assertEquals(config.port, 3001);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("ConfigSchema: storage rule accepts nip05Domains", () => {
  const config = ConfigSchema.parse({
    storage: {
      rules: [{ type: "*", expiration: "1 year", nip05Domains: ["example.org", "edufeed.org"] }],
    },
  });

  assertEquals(config.storage.rules[0].nip05Domains, ["example.org", "edufeed.org"]);
  assertEquals(config.storage.rules[0].pubkeys, undefined);
});

Deno.test("ConfigSchema: storage.nip05 defaults", () => {
  const config = ConfigSchema.parse({});

  assertEquals(config.storage.nip05.refreshIntervalMs, 600_000);
  assertEquals(config.storage.nip05.timeoutMs, 5000);
});

Deno.test("ConfigSchema: storage.nip05.refreshIntervalMs rejects values below one minute", () => {
  const result = ConfigSchema.safeParse({ storage: { nip05: { refreshIntervalMs: 1000 } } });

  assertEquals(result.success, false);
});

Deno.test("ConfigSchema: storage.nip05.refreshIntervalMs accepts 0 (startup only)", () => {
  const config = ConfigSchema.parse({ storage: { nip05: { refreshIntervalMs: 0, timeoutMs: 1000 } } });

  assertEquals(config.storage.nip05.refreshIntervalMs, 0);
  assertEquals(config.storage.nip05.timeoutMs, 1000);
});

Deno.test("ConfigSchema: storage.nip05.timeoutMs rejects values below one second", () => {
  const result = ConfigSchema.safeParse({ storage: { nip05: { timeoutMs: 999 } } });

  assertEquals(result.success, false);
});

Deno.test("ConfigSchema: storage.nip05.refreshIntervalMs rejects values beyond the setTimeout limit", () => {
  const result = ConfigSchema.safeParse({ storage: { nip05: { refreshIntervalMs: 2_147_483_648 } } });

  assertEquals(result.success, false);
  assertEquals(result.error?.issues[0].message.includes("2147483647"), true);
});

Deno.test("ConfigSchema: nip05Domains rejects values that are not bare domains", () => {
  for (const domain of ["https://example.org", "example.org/", "example.org/.well-known", "user:pw@example.org", "example.org?name=alice", ""]) {
    const result = ConfigSchema.safeParse({
      storage: { rules: [{ type: "*", expiration: "1 year", nip05Domains: ["ok.example", domain] }] },
    });

    assertEquals(result.success, false, `domain=${JSON.stringify(domain)}`);
    const issue = result.error!.issues[0];
    assertEquals(issue.path, ["storage", "rules", 0, "nip05Domains", 1]);
    assertEquals(issue.message.includes("Invalid NIP-05 domain"), true, issue.message);
  }
});

Deno.test("ConfigSchema: nip05Domains accepts IDN domains and normalizes to the URL host", () => {
  const config = ConfigSchema.parse({
    storage: { rules: [{ type: "*", expiration: "1 year", nip05Domains: ["bücher.example", "xn--bcher-kva.example", " Example.ORG"] }] },
  });

  assertEquals(config.storage.rules[0].nip05Domains, ["xn--bcher-kva.example", "xn--bcher-kva.example", "example.org"]);
});

Deno.test("ConfigSchema: mirror body timeout defaults", () => {
  const { mirror } = ConfigSchema.parse({});

  assertEquals(mirror.bodyIdleTimeout, 60_000);
  assertEquals(mirror.bodyTimeout, 0);
  assertEquals(ConfigSchema.parse({ mirror: { bodyIdleTimeout: 0 } }).mirror.bodyIdleTimeout, 0, "0 disables the idle bound");
});

Deno.test("ConfigSchema: a deprecated mirror.fetchTimeout leaves the body timeouts at their defaults", () => {
  const { mirror } = ConfigSchema.parse({ mirror: { fetchTimeout: 5000 } });

  assertEquals(mirror.bodyIdleTimeout, 60_000);
  assertEquals(mirror.bodyTimeout, 0);
  assertEquals("fetchTimeout" in mirror, false);
});

Deno.test("ConfigSchema: mirror body timeouts reject values setTimeout cannot delay", () => {
  for (const key of ["bodyIdleTimeout", "bodyTimeout"]) {
    const tooLarge = ConfigSchema.safeParse({ mirror: { [key]: 2_147_483_648 } });
    assertEquals(tooLarge.success, false, key);
    assertEquals(tooLarge.error?.issues[0].message.includes("2147483647"), true);

    assertEquals(ConfigSchema.safeParse({ mirror: { [key]: -1 } }).success, false, `${key} rejects negatives`);
    assertEquals(ConfigSchema.safeParse({ mirror: { [key]: 500.5 } }).success, false, `${key} rejects fractions`);
    assertEquals(ConfigSchema.safeParse({ mirror: { [key]: 2_147_483_647 } }).success, true, `${key} accepts the limit`);
  }
});

Deno.test("ConfigSchema: upload body idle timeout defaults and bounds", () => {
  assertEquals(ConfigSchema.parse({}).upload.bodyIdleTimeout, 60_000);
  assertEquals(ConfigSchema.parse({ upload: { bodyIdleTimeout: 0 } }).upload.bodyIdleTimeout, 0, "0 disables the bound");

  const tooLarge = ConfigSchema.safeParse({ upload: { bodyIdleTimeout: 2_147_483_648 } });
  assertEquals(tooLarge.success, false);
  assertEquals(tooLarge.error?.issues[0].message.includes("2147483647"), true);
});
