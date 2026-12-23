import assert from 'node:assert/strict';
import { ORDER_OFFSET, RECORDS_OFFSET, RECORD_SIZE } from '../src/core/bak.ts';
import { MEMORY_BYTES, type HidLink } from '../src/core/usb.ts';
import { syntheticSetupBak } from './helpers.ts';

/**
 * A DX8 as far as reading and writing a memory goes, holding the synthetic backup. Records every write it receives.
 * As described by Junsi, 0x8C00 is a copy: reading it loads the stored memory, and only order 5 stores the copy.
 */
export class FakeCharger implements HidLink {
  bak = syntheticSetupBak();
  input = new Map<number, number>([[0, 0xa6], [7, 1109], [8, 1000], [9, 0xb4], [10, 0xc0]]);
  selected = 2;
  writes: [address: number, value: number][] = [];
  replies: Uint8Array[] = [];
  silent = false;
  ignoreSelect = false;
  chatter = false; // log reports between the answers
  copy = new Uint8Array(MEMORY_BYTES);
  listCopy = new Uint8Array(66);
  onList: ('store' | 'ignore' | 'damage')[] = []; // what each order to store the list does, then 'store'
  unlocked = false;
  systemCopy = new Uint8Array(0xb4);
  onSystem: ('store' | 'ignore' | 'damage')[] = []; // what each order to store the setup does, then 'store'
  requests = 0;
  lostAt = Infinity; // nothing is answered from this request on; a write that is lost has still arrived
  silentAfter = Infinity; // stops answering once it has received this many writes
  onOrder: 'store' | 'ignore' | 'damage' = 'store';

  constructor() {
    for (const c of [0x100, 0x200]) {
      this.input.set(c + 5, 11292); this.input.set(c + 9, 294);
      for (let r = 19; r < 27; r++) this.input.set(c + r, 0x8000);
    }
  }

  private holding(a: number): number | null {
    const word = (at: number) => this.bak[at]! | (this.bak[at + 1]! << 8);
    if (a === 0x8001) return this.selected;
    if (a >= 0x8400 && a < 0x8400 + 90) {
      this.systemCopy = this.bak.slice(0x200, 0x2b4);
      return word(0x200 + (a - 0x8400) * 2);
    }
    if (a >= 0x8800 && a < 0x8800 + 33) this.listCopy = this.bak.slice(ORDER_OFFSET, ORDER_OFFSET + 66);
    if (a >= 0x8800 && a < 0x8800 + 33) return word(ORDER_OFFSET + (a - 0x8800) * 2);
    if (a >= 0x8c00 && a < 0x8c00 + 96) {
      const at = RECORDS_OFFSET + this.selected * RECORD_SIZE;
      this.copy = this.bak.slice(at, at + MEMORY_BYTES);
      return word(at + (a - 0x8c00) * 2);
    }
    return null;
  }

  async send(q: Uint8Array): Promise<void> {
    assert.equal(q.length, 64);
    assert.equal(q[1], 0x30);
    if (this.silent) return;
    if (++this.requests >= this.lostAt) this.silent = true; // this one still arrives, but its answer does not
    const fn = q[2]!;
    const address = (q[3]! << 8) | q[4]!;
    const count = q[6]!;
    const answer = (...bytes: number[]) => {
      if (this.silent) return;
      const r = new Uint8Array(64);
      r.set([bytes.length + 2, 0x30, ...bytes]);
      if (this.chatter) this.replies.push(Uint8Array.of(40, 0x10, 1, ...new Array<number>(61).fill(0)));
      this.replies.push(r);
    };
    if (fn === 0x10) {
      assert.equal(q[0], 8 + count * 2);
      assert.equal(q[7], count * 2);
      assert.ok(count <= 28, 'more registers than fit in a report');
      const values = Array.from({ length: count }, (_, i) => (q[8 + 2 * i]! << 8) | q[9 + 2 * i]!);
      const value = values[0]!;
      this.writes.push([address, value]);
      if (address === 0x8001 && !this.ignoreSelect) this.selected = value;
      if (address === 0x8003) this.unlocked = value === 0x55aa;
      if (address >= 0x8400 && address < 0x8800) values.forEach((v, i) => { this.systemCopy[(address - 0x8400 + i) * 2] = v & 0xff; this.systemCopy[(address - 0x8400 + i) * 2 + 1] = v >> 8; });
      if (address >= 0x8c00) values.forEach((v, i) => { this.copy[(address - 0x8c00 + i) * 2] = v & 0xff; this.copy[(address - 0x8c00 + i) * 2 + 1] = v >> 8; });
      if (address >= 0x8800 && address < 0x8c00) values.forEach((v, i) => { this.listCopy[(address - 0x8800 + i) * 2] = v & 0xff; this.listCopy[(address - 0x8800 + i) * 2 + 1] = v >> 8; });
      if (address === 0x8004) assert.ok(value === 3 || value === 4 || value === 5, 'an order that this program must never give');
      if (address === 0x8004 && !this.unlocked) { answer(fn | 0x80, 4); return; }
      if (address === 0x8004 && value === 3) {
        const does = this.onSystem.shift() ?? 'store';
        if (does === 'damage') this.systemCopy[0xa0]! ^= 1; // a byte that is no known setting
        if (does !== 'ignore') this.bak.set(this.systemCopy, 0x200);
      }
      if (address === 0x8004 && value === 4) {
        const does = this.onList.shift() ?? 'store';
        if (does === 'damage') this.listCopy[2]! ^= 1;
        if (does !== 'ignore') this.bak.set(this.listCopy, ORDER_OFFSET);
      }
      if (address === 0x8004 && value === 5) {
        if (this.onOrder === 'damage') this.copy[0x62]! ^= 1;
        if (this.onOrder !== 'ignore') this.bak.set(this.copy, RECORDS_OFFSET + this.selected * RECORD_SIZE);
      }
      if (this.writes.length >= this.silentAfter) { this.silent = true; return; }
      answer(fn, q[3]!, q[4]!, 0, count);
      return;
    }
    assert.equal(q[0], 7);
    assert.ok(count <= 30, 'more registers than fit in a report');
    const regs = Array.from({ length: count }, (_, i) => (fn === 4 ? this.input.get(address + i) ?? 0 : this.holding(address + i)));
    if (regs.includes(null)) answer(fn | 0x80, 2);
    else answer(fn, count * 2, ...regs.flatMap((v) => [v! >> 8, v! & 0xff]));
  }

  async receive(): Promise<Uint8Array | null> { return this.replies.shift() ?? null; }
  drain(): void { this.replies = []; }
}
