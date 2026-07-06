import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { withLaunchLock, buildReapPattern } from '../src/server/browser.js';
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

test('buildReapPattern: anchored match does not cross-match a prefix profile dir', () => {
  const dir = '/Users/x/.ai-web-bridge/profile-default';
  // pgrep -f matches against the full command line via ERE; JS RegExp is an
  // adequate stand-in for this simple anchored pattern.
  const pattern = new RegExp(buildReapPattern(dir));
  const own = `--remote-debugging-port=9222 --user-data-dir=${dir} --no-first-run`;
  const sibling = `--remote-debugging-port=9333 --user-data-dir=${dir}-2 --no-first-run`;
  assert.ok(pattern.test(own), 'must match its own profile command line');
  assert.ok(!pattern.test(sibling), 'must NOT match a longer sibling profile dir (default-2)');
});

test('buildReapPattern: escapes regex metacharacters in the path', () => {
  // The literal ".ai-web-bridge" dot must not act as a regex wildcard.
  const pattern = new RegExp(buildReapPattern('/Users/x/.ai-web-bridge/profile-p'));
  assert.ok(!pattern.test('--user-data-dir=/Users/x/Xai-web-bridge/profile-p --foo'), 'dot must be literal');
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

test('withLaunchLock: reclaims an empty lock left by a writer that died mid-create', async () => {
  await withTempHome(async () => {
    const paths = getRuntimePaths(PROFILE);
    mkdirSync(paths.runtimeDir, { recursive: true });
    // Empty lock (writer crashed between create and PID write), backdated well
    // past EMPTY_LOCK_GRACE_MS so it's eligible for reclaim.
    writeFileSync(paths.lockFile, '', 'utf8');
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(paths.lockFile, longAgo, longAgo);
    let ran = false;
    await withLaunchLock(
      PROFILE,
      async () => {
        ran = true;
        return true;
      },
      2000
    );
    assert.ok(ran, 'fn ran after reclaiming the stale empty lock');
    assert.ok(!existsSync(paths.lockFile), 'lock released');
  });
});

test('withLaunchLock: reclaims a lock with non-empty garbage content (no infinite loop)', async () => {
  await withTempHome(async () => {
    const paths = getRuntimePaths(PROFILE);
    mkdirSync(paths.runtimeDir, { recursive: true });
    // Corrupt lock (partial write from a crash): non-empty, non-numeric. Before
    // the fix this was eligible-but-never-unlinked and spun past the deadline.
    writeFileSync(paths.lockFile, 'corrupt', 'utf8');
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(paths.lockFile, longAgo, longAgo);
    let ran = false;
    await withLaunchLock(
      PROFILE,
      async () => {
        ran = true;
        return true;
      },
      2000
    );
    assert.ok(ran, 'fn ran after reclaiming the corrupt lock');
    assert.ok(!existsSync(paths.lockFile), 'lock released');
  });
});
