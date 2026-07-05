import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { withLaunchLock } from '../src/server/browser.js';
import { getRuntimePaths } from '../src/server/runtime-paths.js';

const PROFILE = 'default';

/** Run `body` with $HOME pointed at a throwaway dir so the runtime tree is isolated. */
async function withTempHome(body: () => Promise<void>): Promise<void> {
  const originalHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), 'awb-lock-'));
  process.env.HOME = home;
  try {
    await body();
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  }
}

test('withLaunchLock: serializes concurrent holders (no overlap)', async () => {
  await withTempHome(async () => {
    let active = 0;
    let maxConcurrent = 0;
    const critical = async () => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      await sleep(50);
      active -= 1;
      return true;
    };
    await Promise.all([
      withLaunchLock(PROFILE, critical),
      withLaunchLock(PROFILE, critical),
      withLaunchLock(PROFILE, critical)
    ]);
    assert.equal(maxConcurrent, 1, 'critical sections must never overlap');
  });
});

test('withLaunchLock: releases the lockfile after fn resolves', async () => {
  await withTempHome(async () => {
    const paths = getRuntimePaths(PROFILE);
    await withLaunchLock(PROFILE, async () => {
      assert.ok(existsSync(paths.lockFile), 'lock held during fn');
      return true;
    });
    assert.ok(!existsSync(paths.lockFile), 'lock released after fn');
  });
});

test('withLaunchLock: releases the lockfile even when fn throws', async () => {
  await withTempHome(async () => {
    const paths = getRuntimePaths(PROFILE);
    await assert.rejects(
      withLaunchLock(PROFILE, async () => {
        throw new Error('boom');
      }),
      /boom/
    );
    assert.ok(!existsSync(paths.lockFile), 'lock released after throw');
  });
});

test('withLaunchLock: reclaims a stale lock held by a dead PID', async () => {
  await withTempHome(async () => {
    const paths = getRuntimePaths(PROFILE);
    // A PID that is essentially never alive; seed a stale lock with it.
    mkdirSync(paths.runtimeDir, { recursive: true });
    writeFileSync(paths.lockFile, '2147483646', 'utf8');
    let ran = false;
    // Short timeout: if reclaim failed this would time out and reject.
    await withLaunchLock(
      PROFILE,
      async () => {
        ran = true;
        return true;
      },
      2000
    );
    assert.ok(ran, 'fn ran after reclaiming the stale lock');
    assert.ok(!existsSync(paths.lockFile), 'lock released');
  });
});
