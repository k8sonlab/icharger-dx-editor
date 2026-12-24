// CSV export / import. Pure string in, string out (no fs).
//
// Export columns: slot, marker, name, <one column per field in fields.ts>, raw_hex
// Import only applies cells whose value DIFFERS from what the file currently holds,
// so an unedited CSV produces a byte-identical .bak. raw_hex is informational and is
// never written back; every byte not covered by a field or the name is left untouched.

import { FIELDS, fieldFor, isExported, parseFieldInput, staleVoltage } from './fields.ts';
import { batteryType, getDisplayName, isSameName, getField, hasMemory, listRecords, setField, setName, recordOffset, RECORD_SIZE, type Bak } from './bak.ts';

// ";" and tab split cells too in some spreadsheets, so a cell holding one is quoted.
function quote(v: string): string {
  return /[",;\t\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

// A spreadsheet runs a cell that starts with one of these as a formula, and a backup from someone else can
// hold any name. Export puts one ' before such a name and import takes it off again.
const guardName = (name: string) => (/^'*[=+\-@\t\r]/.test(name) ? `'${name}` : name);
const unguardName = (cell: string) => (/^'+[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell);

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function exportCsv(bak: Bak): string {
  const header = ['slot', 'marker', 'name', ...FIELDS.map((f) => f.key), 'raw_hex', 'format_version'];
  const lines = [header.join(',')];
  for (const r of listRecords(bak)) {
    const row = [
      String(r.slot),
      '0x' + r.marker.toString(16).padStart(4, '0'),
      quote(guardName(r.name)),
      ...FIELDS.map((f) => (isExported(f, batteryType(bak, r.slot), bak.charger) ? getField(bak, r.slot, f).toFixed(f.decimals) : '')),
      toHex(bak.bytes.subarray(recordOffset(r.slot), recordOffset(r.slot) + RECORD_SIZE)),
      '3',
    ];
    lines.push(row.join(','));
  }
  return lines.join('\n') + '\n';
}

export function parseCsv(input: string): string[][] {
  // Spreadsheets may add a byte order mark, and in many countries save with ";" between the cells.
  const text = input.replace(/^\uFEFF/, '');
  const head = text.split(/[\r\n]/, 1)[0]!;
  const sep = head.includes(';') && !head.includes(',') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false;
      } else cell += c;
    } else if (c === '"') inQuotes = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); if (row.some((x) => x !== '')) rows.push(row); }
  return rows;
}

export interface Change { slot: number | null; column: string; from: string; to: string }

/** Applies edits from CSV text onto `bak` (mutates it). Throws on the first invalid cell. */
export function applyCsv(bak: Bak, csvText: string): Change[] {
  const rows = parseCsv(csvText);
  if (rows.length === 0) throw new Error('CSV is empty');
  const header = rows[0]!;
  const col = (name: string) => header.indexOf(name);
  if (col('slot') < 0) throw new Error('CSV has no "slot" column');
  const changes: Change[] = [];

  // Exports from before format 3 put the LiPo voltage under battery types whose own place was not known.
  const unversioned = col('format_version') < 0;
  const oldExport = unversioned && col('raw_hex') >= 0;

  for (const [n, row] of rows.slice(1).entries()) {
    const version = row[col('format_version')]?.trim();
    if (!unversioned && version !== '2' && version !== '3') throw new Error(`Row ${n + 2}: format_version "${version ?? ''}" is not supported; it must be 3`);
    const slot = row[col('slot')]?.trim() ? Number(row[col('slot')]) : NaN;
    if (!hasMemory(bak, slot)) {
      throw new Error(`Row ${n + 2}: invalid slot "${row[col('slot')]}"`);
    }

    const nameIdx = col('name');
    if (nameIdx >= 0) {
      const want = unguardName(row[nameIdx] ?? '');
      const have = getDisplayName(bak, slot).name;
      if (!isSameName(bak, slot, want)) {
        setName(bak, slot, want);
        changes.push({ slot, column: 'name', from: have, to: want });
      }
    }

    for (const f of FIELDS) {
      const idx = col(f.key);
      if (idx < 0 || row[idx] === undefined || row[idx] === '') continue;
      if (staleVoltage(f, batteryType(bak, slot), oldExport ? 1 : Number(version))) continue;
      const want = parseFieldInput(fieldFor(f, batteryType(bak, slot), bak.charger), row[idx]!);
      const have = getField(bak, slot, f);
      if (Number.isNaN(want)) throw new Error(`Row ${n + 2}, ${f.key}: "${row[idx]}" is not a number`);
      if (Math.abs(want - have) > 1e-9) {
        // Without the version column the value may be a LiPo one, left over from an old export with raw_hex removed.
        if (unversioned && f.offsets && batteryType(bak, slot) !== 'LiPo') {
          throw new Error(`Row ${n + 2}, ${f.key}: add a format_version column holding 3 to change the voltages of a ${batteryType(bak, slot)} memory`);
        }
        try { setField(bak, slot, f.key, want); }
        catch (e) { throw new Error(`Row ${n + 2}: ${(e as Error).message}`); }
        changes.push({ slot, column: f.key, from: have.toFixed(f.decimals), to: want.toFixed(f.decimals) });
      }
    }
  }
  return changes;
}
