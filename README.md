# Junsi iCharger DX Series Editor

> **Work in progress, experimental.** Built on DX8 firmware 1.19. Always confirm your changes on the
> charger before you connect a battery, and
> [report back](https://github.com/k8sonlab/icharger-dx-editor/issues) what worked and what did not.

Unofficial web editor and command line tool for the battery memories in an iCharger DX8 `.bak`
backup. Not affiliated with Junsi. The file format was reverse-engineered from one charger, so keep
your original backups and treat this as experimental.

**Currently supported: DX8.** DX12 and DX6 are planned; each needs a backup from that charger to work from.

**After restoring an edited file, check battery type, cells, voltages and currents on the charger's
screen before connecting a battery.** Restoring a file made by this tool has not been tested yet.

## Web editor
Online at <https://dx-editor.k8sonlab.eu> once published (not live yet).

Open a `.bak`, edit memories in forms that follow the charger's menus, reorder them, review every
change, and download a new file. Everything runs in the browser: the file is never uploaded, and the
page's security policy blocks it from sending data. Files with an unknown header open view-only.

```
npm install
npm run dev      # local development
npm run build    # static site in dist/, can be served from any web host
```

### Docker
```
docker build -t dx8-editor .
docker run --rm -p 8080:8080 dx8-editor     # http://localhost:8080
```

### Kubernetes (Helm)
```
helm install dx8 charts/dx8-editor                                                  # from this repo
helm install dx8 oci://ghcr.io/k8sonlab/charts/dx8-editor --version 0.1.0            # from a release
```
Set `ingress.enabled=true` and `ingress.hosts` to expose it. All settings: `charts/dx8-editor/values.yaml`.

### GitHub Pages
In Settings > Pages set the source to "GitHub Actions", then run the workflow "Publish to GitHub Pages".
To publish from a branch other than `main`, first allow it in Settings > Environments > github-pages.

## Releases
```
git tag v0.1.0 && git push origin v0.1.0
```
The release workflow runs all checks, then publishes the container image (amd64 and arm64) and Helm
chart to ghcr.io and creates a GitHub release with the static site as a zip. Tags with a suffix, such
as `v0.2.0-rc.1`, become pre-releases. New ghcr.io packages start private: make them public in the
package settings if others should pull them.

To release a test branch, open Actions > Release > "Run workflow" and pick the branch. That publishes
a pre-release such as `v0.1.0-test-1a2b3c4` (the short commit) and leaves `latest` alone. GitHub shows the button only once the
workflow is on `main`.

## Command line
Needs Node.js >= 22.18 and no installed packages.
```
node src/cli.ts show   private/orig.bak
node src/cli.ts set    private/orig.bak private/edited.bak 13 charge_current_A=8.8 charge_mode=fast name=MyPack
node src/cli.ts move   private/orig.bak private/moved.bak 13 0     # show memory 13 first in the list
node src/cli.ts export private/orig.bak memories.csv
node src/cli.ts import private/orig.bak memories.csv private/edited.bak
node src/cli.ts diff   private/orig.bak private/edited.bak
```
- Output always goes to a new file. An existing one is only replaced with `--force`.
- Only cells you changed are applied; every other byte is copied through untouched.
- Values are range-checked. Choices accept their name or number. Field keys: `docs/fields.csv`.

## Adding a setting
Add one entry to `src/core/fields.ts`. The CLI, CSV and web form pick it up. Then run
`npm run docs:fields` and add a test. What is known and unknown: `docs/format.md`, `docs/unknowns.md`.

## Development
```
npm test
npm run typecheck
```
Tests use synthetic data. To also run the real-file round trip, put a backup at `private/DX8_SAVE1.bak`
(git-ignored; never commit real backups).

```
src/core/   parser, field table, CSV, review checks (no Node APIs, shared by CLI and web)
src/cli.ts  command line
web/        web editor (plain TypeScript, built with Vite)
charts/     Helm chart
deploy/     nginx configuration for the container
docs/       file format notes and field map
```

## License
Copyright (C) 2026 V. Aretakis. Licensed under the GNU Affero General Public License, version 3 only
(AGPL-3.0-only), see `LICENSE`. The charger manual in this repository belongs to Junsi and is not covered.
