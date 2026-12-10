# Releases and updates

Spark updates itself from a signed feed. Two minutes after launch, and every
six hours after that, it reads `stable.json` from the feed. When there's a
newer version, Settings → General offers it. Nothing downloads or restarts
without a click. Every installer is checked against a minisign signature
before Spark keeps it. If the new version doesn't stay up for 60 seconds,
the next launch rolls back to the old one.

The feed is this repo's GitHub Pages site,
`https://<owner>.github.io/<repo>/stable.json`. Spark follows no redirects,
so the installers are served from Pages too.

## One-time setup

1. Generate the signing keys on a trusted machine, from `neutron/`:

   ```bash
   cargo xtask gen-update-keys ~/spark-update-secret.key
   ```

   It prints the public key and writes the secret key to that file. Keep the
   file safe and backed up: if it's lost, installed copies can never update
   again, and everyone has to reinstall by hand.

2. In the repo's Settings → Secrets and variables → Actions, add two secrets:
   - `NEUTRON_UPDATE_PUBLIC_KEY`: the printed public key
   - `NEUTRON_MINISIGN_SECRET_KEY`: the whole secret key file

3. In Settings → Pages, set Source to "GitHub Actions". Then, in Settings →
   Environments → `github-pages`, allow tags matching `v*` to deploy.

## Each release

1. Set the new version in `neutron/host/tauri/src-tauri/tauri.conf.json` and
   `neutron/host/tauri/src-tauri/Cargo.toml`.
2. Push a tag that matches it, like `v0.2.0`.

`.github/workflows/release.yml` checks that the tag matches the version, builds
the macOS and Windows installers, signs them, publishes the feed to Pages, and
attaches the installers to a GitHub Release. A manual run of the workflow only
builds and signs.

The installers aren't code-signed yet, so macOS Gatekeeper and Windows
SmartScreen warn on first install.

## Testing updates locally

1. Make a throwaway key with `cargo xtask gen-update-keys /tmp/test.key`, and
   build with its public key and a local feed:
   `NEUTRON_UPDATE_PUBLIC_KEY=<test public key> NEUTRON_UPDATE_FEED_ORIGIN=http://127.0.0.1:8080`.
2. Sign a newer installer with
   `cargo xtask sign-update-artifact <key> <installer> <version> <platform>`,
   build `stable.json` with `scripts/make-feed-manifest.mjs`, and serve both on
   port 8080.
3. Check: Settings → General offers the update, Download, then Restart.
   Restart waits while a capture is open. Flip one byte of the installer and
   the download must be refused.
