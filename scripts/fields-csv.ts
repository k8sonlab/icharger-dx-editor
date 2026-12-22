// Prints docs/fields.csv from the field table: npm run docs:fields
import { FIELDS } from '../src/core/fields.ts';

const size = { u8: 1, u16: 2, u32: 4 };
const rows = [...FIELDS].sort((a, b) => a.offset - b.offset).map((f) => [
  `0x${f.offset.toString(16)}`, size[f.kind], f.key, f.kind, f.scale, f.min, f.max, f.confidence, f.writable,
  `"${(f.notes ?? '').replace(/"/g, '""')}"`,
].join(','));
console.log(['offset,size,key,kind,scale,min,max,confidence,writable,notes', ...rows].join('\n'));
