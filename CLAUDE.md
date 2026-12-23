# DX8 .bak tool — project brief for Claude Code

Unofficial, reverse-engineered tool for the Junsi iCharger DX8 backup file (`.bak`):
inspect, export battery memories to JSON or CSV, edit, re-import into a NEW `.bak`, and diff two backups.
A browser editor in `web/` uses the same core. It is published to GitHub Pages; CI and release workflows are included. No container or Helm chart (removed on purpose).

## Ground rules
- `src/core/` must stay free of Node-only APIs (no `fs`, no `process`) so the GUI can reuse it unchanged. File access belongs in `src/cli.ts`.
- The field map is data: `src/core/fields.ts`. New findings go there first; the CLI, JSON, CSV and web forms are generated from it. Run `npm run docs:fields` afterwards (CI checks that `docs/fields.csv` matches).
- The web editor must never send data anywhere, and must refuse to save if bytes outside known settings changed (`src/core/review.ts`).
- Charger models are data too: `src/core/chargers.ts`. A new model or firmware is a new profile, not new code.
- Byte-identical round trip is the invariant. Never rewrite bytes the tool does not understand.
- Never write over the input file. Writers produce a new file.
- Never commit real backups (`*.bak`, `private/`). They hold a serial-like string and the owner's memory names. Tests use synthetic data from `tests/helpers.ts`; the real-file test auto-skips unless `private/DX8_SAVE1.bak` exists.
- The one exception is `web/defaults/`: a defaults backup for trying the editor, with the header after the identifying bytes zeroed and everything past the record count erased (deleted memories stay there). Clean any new one the same way. It is never saved as `.bak`.
- Safety-relevant fields (currents, voltages, cell count) are range-checked on write. Fields with `confidence: low` are read-only until verified on the real charger.
- Zero runtime dependencies. Requires Node >= 22.18 (runs `.ts` directly via type stripping). Tests use `node:test`.

## Commands
- `npm test` — run tests
- `npm run typecheck` — needs `npm install` first (typescript, @types/node)
- `npm run dev` / `npm run build` — web editor
- `node src/cli.ts show|export|import|set|move|diff ...` (see README)
- Release: merging a PR into `main` titled `fix:` releases a fix, `feat:` a minor, anything else nothing. By hand: Actions > Release > "Run workflow" on `main`. A release publishes the Pages site.

## Current knowledge
See `docs/format.md`. Confidence levels: high = confirmed by memory names / manual defaults, medium = inferred from other memories, low = guess.

## Next steps
1. Charger test (owner): restore an unedited round-trip file, then one single-field edit, checking the screen before using any battery. This also settles whether there is a checksum. Do this before making the web editor public.
2. Single-change diffs still wanted: regen channel join, the two discharge flags in +0x42.
3. Voltage slots for LiIo, LiFe, LiHV and LTO are inferred from default values and editable; confirm them with a backup that changes each. NiZn, Pb, NiMH and NiCd voltages are not located.
4. Decode the 0xB4-byte global settings block at 0x200 with one change per backup.
5. DX12 is supported (owner's call) from one backup and its manual; no written file has been restored on one yet. DX6 is experimental with a worked-out header and no backup seen; check both against a real DX6 file. The Convert dropdown (`web/main.ts`) lists every charger except the one the file is from. A converter should start from a real backup of the target charger and copy only known settings into it, checked against that charger's limits; never carry over the header or global settings.
