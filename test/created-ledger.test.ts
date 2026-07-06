import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { recordCreatedCanvas } from '../src/adapters/claude-design.js';
import { getRuntimePaths } from '../src/server/runtime-paths.js';

const PROFILE = 'default';

/** Run `body` with $HOME pointed at a throwaway dir so the runtime tree is isolated. */
async function withTempHome(body: () => Promise<void>): Promise<void> {
  const originalHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), 'awb-ledger-'));
  process.env.HOME = home;
  try {
    await body();
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  }
}

test('recordCreatedCanvas: appends one JSONL line per creation to the per-profile ledger', async () => {
  await withTempHome(async () => {
    const paths = getRuntimePaths(PROFILE);
    const first = recordCreatedCanvas(PROFILE, {
      url: 'https://claude.ai/design/p/aaa',
      name: 'first',
      instruction: 'make a landing page',
      design_system: 'acme-ds',
      created_at: '2026-07-06T00:00:00.000Z'
    });
    const second = recordCreatedCanvas(PROFILE, {
      url: 'https://claude.ai/design/p/bbb',
      name: 'second',
      instruction: 'make a pricing page',
      design_system: null,
      created_at: '2026-07-06T00:01:00.000Z'
    });

    assert.equal(first, paths.createdLedgerFile, 'returns the ledger path');
    assert.equal(second, paths.createdLedgerFile);

    const lines = readFileSync(paths.createdLedgerFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2, 'one JSONL line per creation');

    const record1 = JSON.parse(lines[0]!);
    assert.equal(record1.url, 'https://claude.ai/design/p/aaa');
    assert.equal(record1.design_system, 'acme-ds');
    const record2 = JSON.parse(lines[1]!);
    assert.equal(record2.url, 'https://claude.ai/design/p/bbb');
    assert.equal(record2.design_system, null);

    // The ledger is exactly what the harness would read to count its own creations.
    assert.equal(lines.length, 2);
  });
});
