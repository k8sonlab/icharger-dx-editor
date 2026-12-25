# iCharger backup editor — project brief for Claude Code

Unofficial, reverse-engineered tool for Junsi iCharger backup files (`.bak`; DX8 and DX12, experimental DX6, 406 Duo and 4010 Duo):
inspect, export battery memories to JSON or CSV, edit, convert between chargers, re-import into a NEW `.bak`, and diff two backups.
A browser editor in `web/` uses the same core and also talks to a DX8 or DX12 over USB (WebHID). It is published to GitHub Pages; CI and release workflows are included. No container or Helm chart (removed on purpose).

## Ground rules
- `src/core/` must stay free of Node-only APIs (no `fs`, no `process`) so the GUI can reuse it unchanged. File access belongs in `src/cli.ts`.
- The field map is data: `src/core/fields.ts`. New findings go there first; the CLI, JSON, CSV and web forms are generated from it. Run `npm run docs:fields` afterwards (CI checks that `docs/fields.csv` matches).
- USB writes go only through `mayWrite()` in `src/core/usb.ts`, and a model or firmware is added under `usb` only after trying it on a real one (`docs/usb.md`).
- `web/help.html` is the user help page. Update it, and the Beta notice in `web/index.html`, when behaviour or what was tried changes.
- The web editor must never send files, memories, settings or serial numbers anywhere. The only thing sent is the visit count (`web/count.ts`: view, charger model, referring site). It must refuse to save if bytes outside known settings changed (`src/core/review.ts`).
- Charger models are data too: `src/core/chargers.ts`. A new model or firmware is a new profile, not new code.
- Byte-identical round trip is the invariant. Never rewrite bytes the tool does not understand.
- Never write over the input file. Writers produce a new file.
- Never commit real backups (`*.bak`, `private/`). They hold a serial-like string and the owner's memory names. Tests use synthetic data from `tests/helpers.ts`; the real-file test auto-skips unless `private/DX8_SAVE1.bak` exists.
- The one exception is `web/defaults/`: a defaults backup for trying the editor, with the header after the identifying bytes zeroed and everything past the record count erased (deleted memories stay there). Clean any new one the same way. It is never saved as `.bak`.
- Safety-relevant fields (currents, voltages, cell count) are range-checked on write. Fields with `confidence: low` are read-only until verified on the real charger.
- Zero runtime dependencies. Requires Node >= 22.18 (runs `.ts` directly via type stripping). Tests use `node:test`.

- `esp32/` is ESP32-S3 firmware that publishes what it reads over USB to MQTT. Its setting tables are generated from `src/core` (`npm run esp32:fields`); it writes only the memory selection.

## Commands
- `npm test` — run tests
- `npm run typecheck` — needs `npm install` first (typescript, @types/node)
- `npm run dev` / `npm run build` — web editor
- `node src/cli.ts show|export|import|set|move|diff ...` (see README)
- Release: merging a PR into `main` titled `fix:` releases a fix, `feat:` a minor, anything else nothing. By hand: Actions > Release > "Run workflow" on `main`. A release publishes the Pages site.

## Current knowledge
See `docs/format.md`. Confidence levels: high = confirmed by memory names / manual defaults, medium = inferred from other memories, low = guess.

## Next steps
1. Restore tests still wanted (owner): a DX12 and a Duo file, the DX8 charger setup, and the NiZn, Pb, NiMH, NiCd and Power settings. A DX8 restore of edited voltages, capacity, currents and discharge switches worked.
2. Single-change diffs still wanted: regen channel join, Pb charge mode, Balance Only settings.
3. USB still untried: moving memories on a DX8, packs of more than one cell or with a balance lead, reading memories during a charge on a DX12.
4. The selected input source is not located, in the file or over USB.
5. DX12 is supported (owner's call) from one backup and its manual; no written file has been restored on one yet. DX6 is experimental with a worked-out header and no backup seen; check both against a real DX6 file. The Convert dropdown (`web/main.ts`) lists every charger except the one the file is from. A converter should start from a real backup of the target charger and copy only known settings into it, checked against that charger's limits; never carry over the header or global settings.
