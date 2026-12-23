import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syntheticBak, syntheticDx12Bak } from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

test('the CLI changes no file with a header it does not know', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-'));
  try {
    const inp = join(dir, 'in.bak');
    const out = join(dir, 'out.bak');
    const run = (...args: string[]) => execFileSync(process.execPath, [CLI, ...args], { stdio: 'pipe' });
    for (const known of [syntheticBak(), syntheticDx12Bak()]) {
      const other = Uint8Array.from(known);
      other[2] = 0x56; // another firmware
      writeFileSync(inp, other);
      for (const args of [['set', inp, out, '0', 'cells=2'], ['move', inp, out, '0', '0'], ['copy', inp, out, '0', 'x']]) {
        assert.throws(() => run(...args), /can be read but not changed/);
      }
      assert.equal(existsSync(out), false);
      run('show', inp);
      writeFileSync(inp, known);
      run('set', inp, out, '0', 'cells=2');
      rmSync(out);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
