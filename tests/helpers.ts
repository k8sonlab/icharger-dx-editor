import { FILE_SIZE, ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE } from '../src/core/bak.ts';

/** Builds a small synthetic backup (3 records) shaped like a real one. Never contains personal data. */
export function syntheticBak(): Uint8Array {
  const b = new Uint8Array(FILE_SIZE).fill(0xff);
  b.fill(0, 0, 0x200); // header area
  b.set([0xe6, 0x75, 0x55, 0x04, 0xe8, 0x03, 0, 0, 0x83, 0x04, 0, 0, 0x84, 0x04, 0, 0]); // header of the known charger
  b.set([3, 0, 1, 0, 2], ORDER_OFFSET); // count=3, pad, order [1,0,2]

  const rec = (slot: number, marker: number, nameAt: number, name: string) => {
    const o = RECORDS_OFFSET + slot * RECORD_SIZE;
    b.fill(0xff, o, o + RECORD_SIZE);
    b.fill(0, o + 2, o + 0x2e);
    b[o] = marker & 0xff; b[o + 1] = marker >> 8;
    for (let i = 0; i < name.length; i++) b[o + nameAt + i] = name.charCodeAt(i);
    const u16 = (off: number, v: number) => { b[o + off] = v & 0xff; b[o + off + 1] = v >> 8; };
    u16(0x28, 5600); b[o + 0x39] = 10; b[o + 0x3a] = 0; b[o + 0x3b] = 0x02; b[o + 0x3c] = 0; b[o + 0x3d] = 0; b[o + 0x3e] = 3; b[o + 0x3f] = 0; b[o + 0x2d] = 0; b[o + 0x41] = 0; b[o + 0x47] = 1; b[o + 0x4b] = 5; b[o + 0x4c] = 0; b[o + 0x4d] = 5; b[o + 0x4e] = 1; b[o + 0x4f] = 0; b[o + 0x6a] = 0; b[o + 0x8c] = 0; b[o + 0x99] = 0; b[o + 0x9e] = 1; b[o + 0x9f] = 10; b[o + 0x48] = 2;
    u16(0x50, 4200); u16(0x56, 3850); u16(0x5c, 3300);
    u16(0x62, 890); u16(0x64, 1120); u16(0x66, 10); u16(0x68, 50); u16(0x82, 1000); u16(0x8f, 120); u16(0x91, 450); u16(0x8d, 0); u16(0x84, 3); u16(0x86, 10); u16(0x88, 3); u16(0x8a, 3); u16(0x93, 0); u16(0x9c, 100); u16(0x95, 90); u16(0x97, 450); u16(0x9a, 12000);
  };
  rec(0, 0x0000, 2, 'LiPo');
  rec(2, 0x0000, 2, 'LiFe');
  b[RECORDS_OFFSET + 2 * RECORD_SIZE + 0x3d] = 2; // battery type LiFe
  rec(1, 0x55aa, 3, 'iPo_test'); // marker bytes AA 55; 0x00 at +2 mimics the lost leading character
  return b;
}

/** The same memories as a DX12 writes them: only the header's first bytes differ. */
export function syntheticDx12Bak(): Uint8Array {
  const b = syntheticBak();
  b.set([0x0e, 0x76], 0);
  return b;
}

/** The same memories as a Duo writes them: its name in the file, another header and its own type numbers. */
export function syntheticDuoBak(model = '4010DUO', build = model === '406DUO' ? 'Dec 12 2016 11:51:14' : 'Jul  9 2020 16:14:34'): Uint8Array {
  const b = syntheticBak();
  b.fill(0xff, 0, 0x200);
  for (let i = 0; i < model.length; i++) b[0x0e0a + i] = model.charCodeAt(i);
  b[0x0e0a + model.length] = 0;
  for (let i = 0; i < build.length; i++) b[0x0e1a + i] = build.charCodeAt(i);
  b[0x0e1a + build.length] = 0;
  return b;
}

/** A synthetic charger setup block on the DX8 sample, so that no real settings are in the tests. */
export function syntheticSetupBak(): Uint8Array {
  const b = syntheticBak();
  b.fill(0, 0x200, 0x2b4);
  const u16 = (at: number, v: number) => { b[at] = v & 0xff; b[at + 1] = v >> 8; };
  u16(0x202, 800); u16(0x204, 400); u16(0x206, 100); u16(0x20a, 2); u16(0x20c, 16); u16(0x20e, 16);
  for (let n = 0; n < 4; n++) [100, 650, 1600, 0, 145, 100, 1600, 0, 0].forEach((v, i) => u16(0x230 + n * 18 + i * 2, v));
  [1, 1, 1, 1].forEach((v, i) => u16(0x218 + i * 2, v));
  [3, 3, 5, 10].forEach((v, i) => u16(0x220 + i * 2, v));
  [1100, 1100, 45, 45, 0].forEach((v, i) => u16(0x278 + i * 2, v));
  return b;
}
