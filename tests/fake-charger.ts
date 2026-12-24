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
  channel = 0; // as selected for an order
  onStop: 'stop' | 'ignore' = 'stop';
  closesTo = 0; // status after a stop closes the message about the end
  stopMs = 0; // how long a stop takes to show, up to a second on a real charger
  program = 9;
  limits = [0, 0]; // 0x8005 and 0x8006
  onModify: 'follow' | 'ignore' | 'surge' = 'follow';
  modified = 0;
  started: string[] = []; // program, memory number and channel of each start
  onStart: 'run' | 'ignore' | 'ask' = 'run';
  startCurrent = 45; // in 10 mA
  systemCopy = new Uint8Array(0xb4);
  onSystem: ('store' | 'ignore' | 'damage')[] = []; // what each order to store the setup does, then 'store'
  requests = 0;
  dropped: number[] = []; // requests that arrive but get no answer, and the ones after them do
  lostAt = Infinity; // nothing is answered from this request on; a write that is lost has still arrived
  silentAfter = Infinity; // stops answering once it has received this many writes
  onOrder: 'store' | 'ignore' | 'damage' = 'store';

  constructor() {
    for (const c of [0x100, 0x200]) {
      this.input.set(c + 5, 11292); this.input.set(c + 9, 294);
      for (let r = 19; r < 27; r++) this.input.set(c + r, 0x8000);
    }
  }

  /** As seen on a DX8 before a storage without a balance lead. */
  ask(channel: number, question = 18, run = 11): void { this.input.set(channel * 0x100 + 55, run); this.input.set(channel * 0x100 + 4, 0); this.input.set(channel * 0x100 + 57, question); }

  private holding(a: number): number | null {
    const word = (at: number) => this.bak[at]! | (this.bak[at + 1]! << 8);
    if (a === 0x8000) return this.program;
    if (a === 0x8001) return this.selected;
    if (a === 0x8002) return this.channel;
    if (a === 0x8005 || a === 0x8006) return this.limits[a - 0x8005]!;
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
    const lost = this.dropped.includes(this.requests);
    const answer = (...bytes: number[]) => {
      if (this.silent || lost) return;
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
      if (address === 0x8000) this.program = value;
      if (address === 0x8002) this.channel = value;
      if (address === 0x8005) this.limits = values;
      if (address === 0x8003) this.unlocked = value === 0x55aa;
      if (address >= 0x8400 && address < 0x8800) values.forEach((v, i) => { this.systemCopy[(address - 0x8400 + i) * 2] = v & 0xff; this.systemCopy[(address - 0x8400 + i) * 2 + 1] = v >> 8; });
      if (address >= 0x8c00) values.forEach((v, i) => { this.copy[(address - 0x8c00 + i) * 2] = v & 0xff; this.copy[(address - 0x8c00 + i) * 2 + 1] = v >> 8; });
      if (address >= 0x8800 && address < 0x8c00) values.forEach((v, i) => { this.listCopy[(address - 0x8800 + i) * 2] = v & 0xff; this.listCopy[(address - 0x8800 + i) * 2 + 1] = v >> 8; });
      if (address === 0x8004) assert.ok([0, 1, 2, 3, 4, 5, 8, 9].includes(value), 'an order that this program must never give');
      if (address === 0x8004 && !this.unlocked) { answer(fn | 0x80, 4); return; }
      if (address === 0x8004 && value === 0 && this.onStop === 'stop') { // as seen on a DX12
        const at = 0x100 * (this.channel + 1);
        const act = () => {
          const running = this.input.get(at + 55) !== 1;
          if (this.input.get(at + 55) === 40) { this.input.set(at + 55, this.closesTo); return; }
          this.input.set(at + 55, running ? 1 : 0);
          this.input.set(at + 4, 0);
          if (!running) this.input.set(at + 7, 0);
        };
        if (this.stopMs) setTimeout(act, this.stopMs); else act();
      }
      if (address === 0x8004 && value === 2) {
        this.modified++;
        const at = 0x100 * (this.channel + 1) + 4;
        if (this.onModify === 'follow') this.input.set(at, this.limits[0]!);
        if (this.onModify === 'surge') this.input.set(at, this.limits[0]! * 10);
      }
      if (address === 0x8004 && value === 1) {
        this.started.push(`${this.program},${this.selected},${this.channel}`);
        if (this.onStart === 'run') {
          const at = 0x100 * (this.channel + 1);
          this.input.set(at + 55, this.startCurrent < 0 ? 13 : 7);
          this.input.set(at + 4, this.startCurrent & 0xffff);
        }
        if (this.onStart === 'ask') this.ask(this.channel + 1);
      }
      if (address === 0x8004 && (value === 8 || value === 9)) {
        const at = 0x100 * (this.channel + 1);
        assert.ok([11, 12].includes(this.input.get(at + 55)!), 'an answer without a question');
        this.input.set(at + 57, 0);
        this.input.set(at + 55, value === 9 ? 1 : 13);
        if (value === 8) this.input.set(at + 4, this.startCurrent & 0xffff);
      }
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
