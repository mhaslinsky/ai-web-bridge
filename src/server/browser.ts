import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, statSync, openSync, closeSync } from 'node:fs';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * A live holder writes its PID synchronously within microseconds of creating the
 * lock, so an empty/unparseable lock still present after this grace window means
 * the writer died mid-create — safe to reclaim without stealing a just-created lock.
 */
const EMPTY_LOCK_GRACE_MS = 2000;
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { DEFAULT_CDP_PORT, getRuntimePaths } from './runtime-paths.js';
import { ensureInitialized, getActiveProfile, runLegacyMigration } from './profile-store.js';

/** Cache of connected browsers, keyed by profile name. */
const browserPromises = new Map<string, Promise<Browser>>();

/** Resolve which profile to operate on. Defaults to the active profile if not specified. */
function resolveProfile(profile?: string): string {
  if (profile) return profile;
  // First-touch initialization: migrate legacy state, then ensure a default profile exists.
  runLegacyMigration();
  ensureInitialized();
  return getActiveProfile();
}

/** Create the runtime directory tree for `profile` if missing. */
function ensureRuntimeDirs(profile: string): void {
  const paths = getRuntimePaths(profile);
  for (const dir of [paths.root, paths.profileDir, paths.runtimeDir, paths.logsDir]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
}

/** True if Chromium's CDP HTTP endpoint is responding on `port`. */
async function probeCdp(port: number, timeoutMs = 200): Promise<boolean> {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: abortController.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** True if a process with `pid` is currently running (sends signal 0 to test). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Ask the OS for a free TCP port by binding to 0 and reading the assigned port back. */
async function findFreePort(): Promise<number> {
  return new Promise<number>((resolveFn, rejectFn) => {
    const server = createServer();
    server.unref();
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (typeof address === 'object' && address && 'port' in address) {
        const { port } = address;
        server.close(() => resolveFn(port));
      } else {
        rejectFn(new Error('Failed to read assigned port from net.createServer.'));
      }
    });
  });
}

export interface RuntimeStatus {
  profile: string;
  chromeRunning: boolean;
  cdpPort: number | null;
  pid: number | null;
  cdpReachable: boolean;
}

/** Snapshot of the named profile's Chromium runtime state from on-disk pid/port files + a CDP probe. */
export async function getRuntimeStatus(profile?: string): Promise<RuntimeStatus> {
  const profileName = resolveProfile(profile);
  const paths = getRuntimePaths(profileName);
  let pid: number | null = null;
  let cdpPort: number | null = null;
  if (existsSync(paths.pidFile)) {
    const rawPid = readFileSync(paths.pidFile, 'utf8').trim();
    const parsedPid = Number(rawPid);
    if (Number.isInteger(parsedPid) && parsedPid > 0) pid = parsedPid;
  }
  if (existsSync(paths.portFile)) {
    const rawPort = readFileSync(paths.portFile, 'utf8').trim();
    const parsedPort = Number(rawPort);
    if (Number.isInteger(parsedPort) && parsedPort > 0) cdpPort = parsedPort;
  }
  const chromeRunning = pid !== null && isPidAlive(pid);
  const cdpReachable = cdpPort !== null && (await probeCdp(cdpPort, 300));
  return { profile: profileName, chromeRunning, cdpPort, pid, cdpReachable };
}

/**
 * Run `fn` holding an exclusive per-profile launch lock so concurrent launches
 * — two `start`s, or a `start` racing getBrowser's transparent auto-launch —
 * serialize instead of both spawning and orphaning each other. The lock is an
 * O_EXCL file recording the holder's PID; a lock held by a dead process is
 * treated as stale and reclaimed. Cross-process safe (CLI and MCP server are
 * separate processes). Exported for testing.
 */
export async function withLaunchLock<T>(profile: string, fn: () => Promise<T>, timeoutMs = 15000): Promise<T> {
  const paths = getRuntimePaths(profile);
  ensureRuntimeDirs(profile);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      // O_EXCL create + write in one call: no manual fd to leak if the write
      // throws (ENOSPC/quota), unlike a separate openSync/closeSync pair.
      writeFileSync(paths.lockFile, String(process.pid), { flag: 'wx' });
      break;
    } catch (openErr) {
      if ((openErr as NodeJS.ErrnoException).code !== 'EEXIST') throw openErr;
      // Lock exists — reclaim it if the holder is gone, otherwise wait.
      let holderPid: number | null = null;
      try {
        const parsed = Number(readFileSync(paths.lockFile, 'utf8').trim());
        if (Number.isInteger(parsed) && parsed > 0) holderPid = parsed;
      } catch {
        // Lock vanished between the create attempt and read; retry immediately.
      }
      // Reclaim eligibility: a dead recorded holder, OR an empty/unparseable lock
      // that has outlived the write-grace window (its writer died mid-create).
      let reclaim = false;
      if (holderPid !== null) {
        reclaim = !isPidAlive(holderPid);
      } else {
        try {
          reclaim = Date.now() - statSync(paths.lockFile).mtimeMs > EMPTY_LOCK_GRACE_MS;
        } catch {
          // Vanished; retry acquisition.
        }
      }
      if (reclaim) {
        // Re-read immediately before unlinking and remove ONLY if the lock is
        // still the one we judged reclaimable: the same dead PID, or — when the
        // eligible lock had no parseable PID — still not a valid live PID (empty
        // OR non-numeric garbage). Matching the null case on `=== ''` alone left
        // non-empty garbage eligible-but-never-unlinked, spinning forever. The
        // re-read still guards the cross-process race: if a racer wrote a fresh
        // live PID in between, `current` now parses to a valid PID and we back off.
        try {
          const current = readFileSync(paths.lockFile, 'utf8').trim();
          const currentPid = Number(current);
          const stillReclaimable =
            holderPid !== null ? currentPid === holderPid : !(Number.isInteger(currentPid) && currentPid > 0);
          if (stillReclaimable) unlinkSync(paths.lockFile);
        } catch {
          // Vanished or unreadable — another waiter handled it; retry.
        }
        // Honor the deadline on the reclaim path too, so a lock that keeps
        // reappearing (adversarial recreation, or an unlink that loses a race)
        // can't spin past the timeout.
        if (Date.now() > deadline) {
          throw new Error(`Timed out acquiring launch lock for profile "${profile}" (reclaim did not converge).`);
        }
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out acquiring launch lock for profile "${profile}" (held by pid ${holderPid ?? 'unknown'}).`
        );
      }
      await sleep(200);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      unlinkSync(paths.lockFile);
    } catch {
      // Already removed (e.g. reclaimed as stale after a crash); nothing to do.
    }
  }
}

/**
 * Best-effort: SIGKILL any Chromium still bound to `profileDir`'s user-data-dir.
 * Called only once we've committed to a (re)launch because no reachable instance
 * exists — so any process still holding the dir is a wedged/orphaned instance.
 * Chromium refuses a second instance on the same user-data-dir, which is how a
 * prior double-launch wedges; reaping clears it so the fresh launch succeeds.
 * Uses pgrep; a no-op where pgrep is unavailable. Returns the PIDs it killed.
 */
/**
 * Build the anchored `pgrep -f` pattern that matches ONLY this profile's
 * Chromium. Anchoring (require whitespace — the next launch arg — or end-of-line
 * right after the dir) stops a profile dir that is a PREFIX of another (e.g.
 * profile-default vs profile-default-2, both valid names) from cross-matching.
 * Regex metacharacters in the path are escaped so pgrep's ERE treats it literally.
 * Exported for testing.
 */
export function buildReapPattern(profileDir: string): string {
  const escapedDir = profileDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `user-data-dir=${escapedDir}( |$)`;
}

async function reapOrphanChromium(profileDir: string): Promise<number[]> {
  const killed: number[] = [];
  const pattern = buildReapPattern(profileDir);
  let stdout = '';
  try {
    // Async execFile (not spawnSync) so the pgrep fork+wait doesn't block the
    // event loop — this path is reachable from the MCP server via getBrowser.
    ({ stdout } = await execFileAsync('pgrep', ['-f', pattern]));
  } catch (pgrepErr) {
    // pgrep exits 1 when nothing matches (normal) and ENOENT where it's absent;
    // reject carries any partial stdout. No matches / unavailable → nothing to reap.
    stdout = (pgrepErr as { stdout?: string }).stdout ?? '';
    if (!stdout) return killed;
  }
  for (const line of stdout.split('\n')) {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // Already gone.
    }
  }
  return killed;
}

export interface LaunchOptions {
  profile?: string;
  port?: number;
  detached?: boolean;
}

/**
 * Launch a detached Chromium against the named profile's user-data-dir.
 * The first profile to launch keeps DEFAULT_CDP_PORT (9222) for backward
 * familiarity; subsequent profiles get OS-assigned free ports. The process
 * survives this process exiting so the CLI and MCP server can both attach
 * via CDP independently.
 */
export async function launchChromium(opts: LaunchOptions = {}): Promise<{ profile: string; pid: number; port: number }> {
  const profileName = resolveProfile(opts.profile);
  ensureRuntimeDirs(profileName);
  const paths = getRuntimePaths(profileName);

  // Fast path: already reachable, so skip the lock entirely.
  const preStatus = await getRuntimeStatus(profileName);
  if (preStatus.chromeRunning && preStatus.cdpReachable && preStatus.pid) {
    return { profile: profileName, pid: preStatus.pid, port: preStatus.cdpPort ?? DEFAULT_CDP_PORT };
  }

  return withLaunchLock(profileName, async () => {
    // Re-check under the lock: a racing launcher may have finished while we waited.
    const status = await getRuntimeStatus(profileName);
    if (status.chromeRunning && status.cdpReachable && status.pid) {
      return { profile: profileName, pid: status.pid, port: status.cdpPort ?? DEFAULT_CDP_PORT };
    }

    // Committed to launching: reap any wedged/orphaned Chromium still holding
    // this profile's user-data-dir so the fresh instance doesn't collide with it.
    const reaped = await reapOrphanChromium(paths.profileDir);
    if (reaped.length > 0) {
      process.stderr.write(
        `[ai-web-bridge] reaped orphaned Chromium pid(s) ${reaped.join(', ')} for profile "${profileName}"\n`
      );
      await sleep(300); // let the OS release the user-data-dir singleton lock
    }

    // Pick a port: explicit > previously-used > default if free > OS-assigned.
    let port = opts.port ?? status.cdpPort ?? DEFAULT_CDP_PORT;
    if (await probeCdp(port, 200)) {
      // Port is in use by something else; let the OS pick.
      port = await findFreePort();
    }

    const chromiumExecutable = chromium.executablePath();
    if (!chromiumExecutable) {
      throw new Error("Playwright's bundled Chromium isn't installed. Run: npx playwright install chromium");
    }

    const launchArgs = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${paths.profileDir}`,
      '--no-default-browser-check',
      '--no-first-run',
      '--disable-features=ChromeWhatsNewUI,GlobalMediaControls'
    ];

    const stdoutFd = openSync(`${paths.logsDir}/chrome.out.log`, 'a');
    const stderrFd = openSync(`${paths.logsDir}/chrome.err.log`, 'a');

    const child = spawn(chromiumExecutable, launchArgs, {
      detached: opts.detached !== false,
      stdio: ['ignore', stdoutFd, stderrFd]
    });
    if (typeof child.pid !== 'number') {
      // spawn returns pid:undefined on failure (it never throws synchronously),
      // so close the parent's log FDs on this error path too — otherwise repeated
      // spawn failures leak two descriptors each in the long-lived MCP server.
      closeSync(stdoutFd);
      closeSync(stderrFd);
      throw new Error('Failed to spawn Chromium: no PID returned.');
    }
    child.unref();
    // spawn duplicated these into the child; close the parent's copies so each
    // launch doesn't leak two descriptors in the long-lived MCP server process.
    closeSync(stdoutFd);
    closeSync(stderrFd);

    writeFileSync(paths.pidFile, String(child.pid), 'utf8');
    writeFileSync(paths.portFile, String(port), 'utf8');

    // Wait up to 8s for the CDP port to come up.
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await probeCdp(port, 250)) return { profile: profileName, pid: child.pid, port };
      await sleep(150);
    }
    throw new Error(
      `Chromium for profile "${profileName}" launched (pid ${child.pid}) but CDP port ${port} did not become reachable within 8s.`
    );
  });
}

/** Send SIGTERM to the named profile's recorded Chromium PID; no-op if not running. */
export async function stopChromium(profile?: string): Promise<{ profile: string; stopped: boolean; pid: number | null }> {
  const profileName = resolveProfile(profile);
  const status = await getRuntimeStatus(profileName);
  if (!status.chromeRunning || status.pid === null) return { profile: profileName, stopped: false, pid: null };
  try {
    process.kill(status.pid, 'SIGTERM');
  } catch {
    return { profile: profileName, stopped: false, pid: status.pid };
  }
  // Drop any cached Browser pointing at this profile so the next caller reconnects.
  browserPromises.delete(profileName);
  return { profile: profileName, stopped: true, pid: status.pid };
}

/**
 * Get a connected Browser for the named profile (or the active one). Hybrid
 * recovery: if Chromium isn't reachable, launches it transparently. The
 * returned Browser owns the persistent BrowserContext for that profile's
 * user-data-dir.
 */
export async function getBrowser(profile?: string): Promise<Browser> {
  const profileName = resolveProfile(profile);
  const cached = browserPromises.get(profileName);
  if (cached) {
    try {
      const browser = await cached;
      if (browser.isConnected()) return browser;
    } catch {
      // fall through and reconnect
    }
    browserPromises.delete(profileName);
  }

  const launching = (async () => {
    let status = await getRuntimeStatus(profileName);
    if (!status.cdpReachable) {
      await launchChromium({ profile: profileName });
      status = await getRuntimeStatus(profileName);
    }
    const port = status.cdpPort ?? DEFAULT_CDP_PORT;
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    browser.on('disconnected', () => {
      browserPromises.delete(profileName);
    });
    return browser;
  })();

  browserPromises.set(profileName, launching);
  return launching;
}

/**
 * Get the first usable BrowserContext on the named profile's Chromium.
 * Prefers an existing context (so Playwright sees the user's logged-in tabs);
 * creates one only if none exists.
 */
export async function getContext(profile?: string): Promise<BrowserContext> {
  const browser = await getBrowser(profile);
  const contexts = browser.contexts();
  if (contexts.length > 0 && contexts[0]) return contexts[0];
  return browser.newContext();
}

/**
 * Get a Page on the named profile (or active profile) targeting `targetUrl`.
 * If a tab is already on a matching origin, reuse it; otherwise open a new
 * tab.
 */
export async function getPage(targetUrl?: string, profile?: string): Promise<Page> {
  const context = await getContext(profile);
  const openPages = context.pages();
  if (targetUrl) {
    const target = new URL(targetUrl);
    for (const page of openPages) {
      try {
        const pageUrl = new URL(page.url());
        if (pageUrl.host === target.host) {
          if (!page.url().startsWith(targetUrl)) {
            process.stderr.write(`[ai-web-bridge] nav(getPage:reuse): ${page.url()} -> ${targetUrl}\n`);
            await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
          }
          return page;
        }
      } catch {
        // ignore, try next page
      }
    }
    const freshPage = await context.newPage();
    process.stderr.write(`[ai-web-bridge] nav(getPage:newtab): -> ${targetUrl}\n`);
    await freshPage.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    return freshPage;
  }
  if (openPages.length > 0 && openPages[0]) return openPages[0];
  return context.newPage();
}
