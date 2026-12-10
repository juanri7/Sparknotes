#!/usr/bin/env node
/**
 * Build the signed-feed update manifest (task 17, CAP-18).
 *
 * The driver fetches `{feed_origin}/{channel}.json` and looks up
 * `platforms[current_platform_key()]` (`darwin-aarch64` /
 * `windows-x86_64`). Artifact URLs must stay on the feed origin; the
 * driver refuses anything else before a single byte is downloaded.
 *
 * Usage:
 *   node scripts/make-feed-manifest.mjs \
 *     --version 1.1.0 --channel stable \
 *     --base-url https://updates.example.com/releases/1.1.0 \
 *     --notes "Bug fixes and performance improvements." \
 *     --platform darwin-aarch64 --file Neutron-1.1.0-aarch64.dmg \
 *     --sig-file Neutron-1.1.0-aarch64.dmg.minisig \
 *     [--platform windows-x86_64 --file ... --sig-file ...] \
 *     --out stable.json
 *
 * Signature files hold the full minisign signature box text (as printed by
 * `cargo xtask sign-update-artifact`), which is what the driver verifies.
 */
import { readFileSync, writeFileSync } from "node:fs";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1 || i + 1 >= process.argv.length) {
    console.error(`missing --${name}`);
    process.exit(1);
  }
  return process.argv[i + 1];
}

function collectPlatforms(baseUrl) {
  const platforms = {};
  const argv = process.argv;
  let i = 0;
  while (i < argv.length) {
    if (argv[i] === "--platform") {
      const key = argv[i + 1];
      if (argv[i + 2] !== "--file" || argv[i + 4] !== "--sig-file") {
        console.error(
          "each --platform must be followed by --file <f> --sig-file <s>",
        );
        process.exit(1);
      }
      const file = argv[i + 3];
      const sigFile = argv[i + 5];
      const signature = readFileSync(sigFile, "utf8").trimEnd() + "\n";
      platforms[key] = {
        url: `${baseUrl}/${file.split("/").pop()}`,
        signature,
      };
      i += 6;
    } else {
      i += 1;
    }
  }
  return platforms;
}

const manifest = {
  version: arg("version"),
  notes: process.argv.includes("--notes") ? arg("notes") : "",
  platforms: collectPlatforms(arg("base-url").replace(/\/+$/, "")),
};

if (Object.keys(manifest.platforms).length === 0) {
  console.error("no --platform entries given");
  process.exit(1);
}

const out = arg("out");
writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
console.log(`wrote ${out} for v${manifest.version}`);
