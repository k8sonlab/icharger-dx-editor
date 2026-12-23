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
Online at <https://icharger-editor.k8sonlab.eu> once published (not live yet).

Open a `.bak`, edit memories in forms that follow the charger's menus, drag them into another order, add new ones from
a built-in template or an existing memory, review every
change, and download a new file. "Export JSON" saves all memories with the
charger model, editor version and a format version (raw record bytes optional), and "Import JSON"
applies your edits to the open `.bak`, with the same range checks and review. Everything runs in the browser: the file is never uploaded, and the
page's security policy blocks it from sending data. Files with an unknown header open view-only.

```
npm install
npm run dev      # local development
npm run build    # static site in dist/, can be served from any web host
```

## Releases
Merging a pull request into `main` releases according to its title:

| Title starts with | Release | Example        |
|-------------------|---------|----------------|
| `fix:`            | fix     | 0.1.0 -> 0.1.1 |
| `feat:`           | minor   | 0.1.1 -> 0.2.0 |
| anything else     | none    |                |

A release includes everything on `main`, also earlier merges that released nothing. To release without
a merge, open Actions > Release > "Run workflow", keep the branch on `main` and pick `fix` or `minor`.

The workflow runs all checks, tags that commit of `main`, creates a GitHub release with the static
site as a zip, and publishes the same build to GitHub Pages. The first release counts from the version in
`package.json`; after that the version follows the latest release tag, so no file needs editing.
Pushing a tag by hand releases nothing.

Picking another branch makes a test release such as `0.1.1-test-1a2b3c4` (the short commit), marked
as a pre-release. It does not change the published page.

GitHub Pages needs one setting first: in Settings > Pages set the source to "GitHub Actions".

## Command line
Needs Node.js >= 22.18 and no installed packages.
```
node src/cli.ts show   private/orig.bak
node src/cli.ts set    private/orig.bak private/edited.bak 13 charge_current_A=8.8 charge_mode=fast name=MyPack
node src/cli.ts move   private/orig.bak private/moved.bak 13 0     # show memory 13 first in the list
node src/cli.ts copy   private/orig.bak private/added.bak 0 MyNewPack   # new memory from memory 0
node src/cli.ts export private/orig.bak memories.json          # or .csv; --raw adds the record bytes to JSON
node src/cli.ts import private/orig.bak memories.json private/edited.bak
node src/cli.ts diff   private/orig.bak private/edited.bak
```
- Output always goes to a new file. An existing one is only replaced with `--force`.
- Only cells you changed are applied; every other byte is copied through untouched.
- Values are range-checked. Choices accept their name or number. Field keys: `docs/fields.csv`.

## Adding a setting
Add one entry to `src/core/fields.ts`. The CLI, JSON, CSV and web form pick it up. Then run
`npm run docs:fields` and add a test. What is known and unknown: `docs/format.md`, `docs/unknowns.md`.

## Development
```
npm test
npm run typecheck
```
Tests use synthetic data. To also run the real-file round trip, put a backup at `private/DX8_SAVE1.bak`
(git-ignored; never commit real backups).

```
src/core/   parser, field table, JSON, CSV, review checks (no Node APIs, shared by CLI and web)
src/cli.ts  command line
web/        web editor (plain TypeScript, built with Vite)
docs/       file format notes and field map
```

## License
Copyright (C) 2026 V. Aretakis. Licensed under the GNU Affero General Public License, version 3 only
(AGPL-3.0-only), see `LICENSE`. The charger manual in this repository belongs to Junsi and is not covered.
