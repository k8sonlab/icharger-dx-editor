# Junsi iCharger Backup Editor

> **Beta.** On one DX8 (firmware 1.19), a file made by this tool has been loaded and checked:
> new memories with their cell voltages, capacity and currents. No restored file has been confirmed on a DX12 or a Duo; on one DX12, writing over USB was tried and read back. The
> tool is worked out from backups of the DX8 (1.19), DX12 (1.19), 406 Duo (2.18 and 2.19) and 4010 Duo (2.19). Keep your
> original backup, check every value on the charger before you connect a battery, and
> [report back](https://github.com/k8sonlab/icharger-dx-editor/issues) what worked and what did not.

Unofficial web editor and command line tool for the battery memories in an iCharger DX8 `.bak`
backup. Not affiliated with Junsi. The file formats were reverse-engineered from a few backups, so keep
your original backups and treat this as beta software.

**Supported:** DX8 and DX12.

**Experimental:** DX6, 406 Duo and 4010 Duo. They can be edited, but no edited DX6 or Duo file has been restored on a charger yet. No DX6 backup has been seen at all: its file is assumed to be laid out like the DX8's. Memories can also be copied between all of these chargers, in any direction ("Convert to" in the editor, or `node src/cli.ts convert from.bak into.bak out.bak`).

**Planned:** S6, S8, 456 Duo, 458 Duo, 4512 Duo and X6. Each needs a backup from that charger to work from.

**After restoring an edited file, check battery type, cells, voltages and currents on the charger's
screen before connecting a battery.** Only part of a DX8 file made by this tool has been checked this way, and nothing on a DX12 or a Duo.

## Web editor
Online at <https://icharger-editor.k8sonlab.eu> once published (not live yet).

No backup at hand? "Try it with DX8 defaults" opens a blank DX8 (the built-in memories and default settings) to look
around in. It cannot be saved as a `.bak`.

Open a `.bak`, edit memories in forms that follow the charger's menus, drag them into another order, add new ones from
a built-in template or an existing memory, change a DX8 memory's battery type (other settings are kept, cell
voltages become the new type's defaults; not to or from Power), change the DX8's charger setup (temperature, fans, output
power, input limits, anti-spark, USB PD, language, beep tones and LCD screen), review every
change, and download a new file. "Export JSON" saves all memories and the
DX8 charger setup with the charger model, editor version and a format version (raw record bytes optional), and "Import JSON"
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

A release includes everything on `main`, also earlier merges that released nothing. If a `feat:` is
among them, it is a minor release even when the merge that started it was a `fix:`. To release without
a merge, open Actions > Release > "Run workflow", keep the branch on `main` and pick `fix` or `minor`.

The workflow runs all checks, tags that commit of `main`, creates a GitHub release with the static
site as a zip, and publishes the same build to GitHub Pages. The first release counts from the version in
`package.json`; after that the version follows the latest release tag, so no file needs editing.
Pushing a tag by hand releases nothing.

Picking another branch makes a test release such as `0.1.1-test-1a2b3c4` (the short commit), marked
as a pre-release. It does not change the published page.

GitHub Pages needs one setting first: in Settings > Pages set the source to "GitHub Actions".

### USB (DX8 and DX12)
| Model | Over USB |
|---|---|
| DX8 and DX12, firmware 1.19 | read and write |
| DX8 and DX12, other firmware | read only |
| All others | not yet |

In Chrome or Edge on a computer, "Connect to a USB charger" reads the memories, the charger setup and live channel
values. Reading the memories needs both channels ready, with the main screen showing. While a channel is in use, the
page connects with the live values only and offers to read the memories once both are ready. "Save USB backup" stores what was read; it opens
again in the editor, but it is not a `.bak` and cannot be restored yet.

On firmware 1.19 you can add memories, edit your own and use "Review and write", move memories in the list, or delete one of your own. It offers a USB backup before the first
write, refuses while a channel is in use or when the memory was changed on the charger in the meantime, and reads every
memory back to compare it. "Undo last write" puts the old version back while the page stays open. The charger setup is
written the same way, for the settings the editor knows; only one change each has been tried on a real DX8 and DX12 so far.
Moving a memory was tried on one real DX12. On a DX8 and DX12 (firmware 1.19) the Live tab can also
start a charge, storage or discharge with a lithium memory, stop a channel, clear its results and answer the charger's questions. It can also connect while a channel is running. Built-in memories cannot be edited over USB. How it works: `docs/usb.md`.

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
