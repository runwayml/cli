import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import {
  detectInstallMethod,
  getUpdateCheckCachePath,
  getUpgradeCommand,
  isHomebrewBinaryPath,
  isNewerVersion,
  readUpdateCheckCache,
  shouldCheckForUpdates,
  startUpdateCheck,
  UPDATE_CHECK_INTERVAL_MS,
  writeUpdateCheckCache,
} from '../src/updateCheck.js';
import {
  buildFixtureCatalog,
  createMockFetch,
  createTempDir,
  jsonResponse,
  MemoryWritable,
} from './helpers.js';

describe('updateCheck', () => {
  it('compares semver versions accurately and ignores prereleases', () => {
    expect(isNewerVersion('0.2.0', '0.1.0')).toBe(true);
    expect(isNewerVersion('0.1.1', '0.1.0')).toBe(true);
    expect(isNewerVersion('1.0.0', '0.9.9')).toBe(true);
    expect(isNewerVersion('v1.2.3', '1.2.2')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.0.9', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.2.0-beta.1', '0.1.0')).toBe(false);
    expect(isNewerVersion('1.2.3+build-prod', '1.2.2')).toBe(true);
    expect(isNewerVersion('1.2.3', '1.2.3-beta.1')).toBe(true);
    expect(isNewerVersion('1.2.3', '1.2.3+build-1')).toBe(false);
    expect(isNewerVersion('not-a-version', '0.1.0')).toBe(false);
  });

  it('detects npm, standalone binary, and Homebrew install methods and selects the right upgrade command', () => {
    const identity = (p: string) => p;

    expect(
      detectInstallMethod({
        execPath: '/usr/local/bin/node',
        argv1: '/path/to/dist/index.js',
        env: {},
        realpath: identity,
      })
    ).toBe('npm');
    expect(
      detectInstallMethod({
        execPath: '/opt/homebrew/Cellar/node/22.14.0/bin/node',
        argv1: '/opt/homebrew/lib/node_modules/@runwayml/cli/dist/index.js',
        env: {},
        realpath: identity,
      })
    ).toBe('npm');
    expect(
      detectInstallMethod({
        execPath: '/Users/me/.local/bin/runway',
        argv1: '/$bunfs/root/index.js',
        env: {},
        realpath: identity,
      })
    ).toBe('binary');
    // Standalone binary installed into /usr/local/bin via install.sh must NOT be misclassified as Homebrew
    expect(
      detectInstallMethod({
        execPath: '/usr/local/bin/runway',
        argv1: '/$bunfs/root/index.js',
        env: {},
        realpath: identity,
      })
    ).toBe('binary');
    expect(
      detectInstallMethod({
        execPath: '/opt/homebrew/bin/runway',
        argv1: '/$bunfs/root/index.js',
        env: {},
        realpath: identity,
      })
    ).toBe('binary');
    expect(
      detectInstallMethod({
        execPath: 'C:\\tools\\runway.exe',
        argv1: 'B:/~BUN/root/index.js',
        env: {},
        realpath: identity,
      })
    ).toBe('binary');

    // Homebrew installs across Apple Silicon, Intel macOS, Linuxbrew, and custom HOMEBREW_PREFIX
    expect(
      detectInstallMethod({
        execPath: '/opt/homebrew/bin/runway',
        argv1: '/$bunfs/root/index.js',
        env: {},
        realpath: p =>
          p === '/opt/homebrew/bin/runway' ? '/opt/homebrew/Cellar/runway/0.1.0/bin/runway' : p,
      })
    ).toBe('homebrew');
    expect(
      detectInstallMethod({
        execPath: '/usr/local/Cellar/runway/0.1.0/bin/runway',
        argv1: '/$bunfs/root/index.js',
        env: {},
        realpath: identity,
      })
    ).toBe('homebrew');
    expect(
      detectInstallMethod({
        execPath: '/home/linuxbrew/.linuxbrew/bin/runway',
        argv1: '/$bunfs/root/index.js',
        env: {},
        realpath: p =>
          p === '/home/linuxbrew/.linuxbrew/bin/runway'
            ? '/home/linuxbrew/.linuxbrew/Cellar/runway/0.2.0/bin/runway'
            : p,
      })
    ).toBe('homebrew');
    expect(
      detectInstallMethod({
        execPath: '/custom/brew/bin/runway',
        argv1: '/$bunfs/root/index.js',
        env: { HOMEBREW_PREFIX: '/custom/brew' },
        realpath: p =>
          p === '/custom/brew/bin/runway' ? '/custom/brew/Cellar/runway/0.3.0/bin/runway' : p,
      })
    ).toBe('homebrew');
    expect(
      isHomebrewBinaryPath('/opt/homebrew/Cellar/other/1.0.0/bin/runway', {
        env: {},
        realpath: identity,
      })
    ).toBe(false);

    expect(getUpgradeCommand('npm')).toBe('npm install -g @runwayml/cli@latest');
    expect(getUpgradeCommand('homebrew')).toBe('brew upgrade runwayml/tap/runway');
    expect(getUpgradeCommand('binary', undefined, undefined, 'darwin')).toBe(
      'curl -fsSL https://raw.githubusercontent.com/runwayml/cli/main/install.sh | sh'
    );
    expect(getUpgradeCommand('binary', undefined, undefined, 'win32')).toBe(
      'https://github.com/runwayml/cli/releases/latest'
    );
  });

  it('suppresses update checks in non-TTY, JSON, quiet, CI, NO_UPDATE_NOTIFIER, RUNWAY_NO_UPDATE_CHECK, and VITEST environments', () => {
    const enabled = {
      stdoutIsTTY: true,
      stderrIsTTY: true,
      outputFormat: undefined,
      quiet: false,
      env: {},
    };
    expect(shouldCheckForUpdates(enabled)).toBe(true);
    expect(shouldCheckForUpdates({ ...enabled, stdoutIsTTY: false })).toBe(false);
    expect(shouldCheckForUpdates({ ...enabled, stderrIsTTY: false })).toBe(false);
    expect(shouldCheckForUpdates({ ...enabled, outputFormat: 'json' })).toBe(false);
    expect(shouldCheckForUpdates({ ...enabled, quiet: true })).toBe(false);
    expect(shouldCheckForUpdates({ ...enabled, env: { CI: 'true' } })).toBe(false);
    expect(shouldCheckForUpdates({ ...enabled, env: { CI: '1' } })).toBe(false);
    expect(shouldCheckForUpdates({ ...enabled, env: { CI: 'false' } })).toBe(true);
    expect(shouldCheckForUpdates({ ...enabled, env: { NO_UPDATE_NOTIFIER: '1' } })).toBe(false);
    expect(shouldCheckForUpdates({ ...enabled, env: { RUNWAY_NO_UPDATE_CHECK: '1' } })).toBe(false);
    expect(shouldCheckForUpdates({ ...enabled, env: { VITEST: 'true' } })).toBe(false);
  });

  it('caches update checks for 24h and prints concise upgrade notices to stderr for npm and binary installs', async () => {
    const cacheDir = createTempDir();
    const configDir = createTempDir();
    const catalog = buildFixtureCatalog();
    let currentTime = 1_700_000_000_000;
    let registryCalls = 0;

    const { fetch } = createMockFetch(req => {
      if (req.url.startsWith('https://registry.npmjs.org/')) {
        registryCalls++;
        return jsonResponse({ name: '@runwayml/cli', version: '0.3.0' });
      }
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stdoutIsTTY: true,
      stderrIsTTY: true,
      env: {
        RUNWAYML_API_SECRET: 'key_test_1234567890',
        RUNWAYML_BASE_URL: 'https://api.test.local',
      },
      paths: { cacheDir, configDir },
      now: () => currentTime,
      fetch,
      updateCheck: { currentVersion: '0.1.0' },
    };

    // 1. First run fetches registry, caches result, and prints npm upgrade notice on stderr
    const out1 = new MemoryWritable();
    const err1 = new MemoryWritable();
    const code1 = await runCli(['models', 'list'], {
      ...baseCtx,
      installMethod: 'npm',
      stdout: out1,
      stderr: err1,
    });
    expect(code1).toBe(0);
    expect(registryCalls).toBe(1);
    expect(err1.toString()).toContain('Update available:');
    expect(err1.toString()).toContain('0.3.0');
    expect(err1.toString()).toContain('npm install -g @runwayml/cli@latest');
    expect(out1.toString()).not.toContain('Update available');

    const cachePath = getUpdateCheckCachePath({ paths: { cacheDir }, env: {} });
    expect(fs.existsSync(cachePath)).toBe(true);

    // 2. Second run within 24h uses cache (0 extra registry fetches) and shows binary command when installMethod=binary
    currentTime += 60 * 60 * 1000; // +1 hour
    const err2 = new MemoryWritable();
    const code2 = await runCli(['models', 'list'], {
      ...baseCtx,
      installMethod: 'binary',
      updateCheck: { ...baseCtx.updateCheck, platform: 'darwin' },
      stdout: new MemoryWritable(),
      stderr: err2,
    });
    expect(code2).toBe(0);
    expect(registryCalls).toBe(1);
    expect(err2.toString()).toContain(
      'curl -fsSL https://raw.githubusercontent.com/runwayml/cli/main/install.sh | sh'
    );

    // 2a. Homebrew install shows `brew upgrade runwayml/tap/runway`
    const errBrew = new MemoryWritable();
    const codeBrew = await runCli(['models', 'list'], {
      ...baseCtx,
      installMethod: 'homebrew',
      stdout: new MemoryWritable(),
      stderr: errBrew,
    });
    expect(codeBrew).toBe(0);
    expect(registryCalls).toBe(1);
    expect(errBrew.toString()).toContain('brew upgrade runwayml/tap/runway');

    // 2b. No notice when installed version is already at or above the cached latest version
    const errCurrent = new MemoryWritable();
    const codeCurrent = await runCli(['models', 'list'], {
      ...baseCtx,
      installMethod: 'npm',
      updateCheck: { currentVersion: '0.3.0' },
      stdout: new MemoryWritable(),
      stderr: errCurrent,
    });
    expect(codeCurrent).toBe(0);
    expect(registryCalls).toBe(1);
    expect(errCurrent.toString()).toBe('');

    // 3. After 24h TTL expires, registry is queried again
    currentTime += UPDATE_CHECK_INTERVAL_MS + 1000;
    const err3 = new MemoryWritable();
    const code3 = await runCli(['models', 'list'], {
      ...baseCtx,
      installMethod: 'npm',
      stdout: new MemoryWritable(),
      stderr: err3,
    });
    expect(code3).toBe(0);
    expect(registryCalls).toBe(2);

    // 4. Suppressed in --json or -q mode (no notice, no registry call even after TTL expires)
    currentTime += UPDATE_CHECK_INTERVAL_MS + 1000;
    const jsonOut = new MemoryWritable();
    const jsonErr = new MemoryWritable();
    expect(
      await runCli(['models', 'list', '--json'], {
        ...baseCtx,
        stdout: jsonOut,
        stderr: jsonErr,
      })
    ).toBe(0);
    expect(registryCalls).toBe(2);
    expect(jsonErr.toString()).toBe('');
    expect(Array.isArray(JSON.parse(jsonOut.toString()))).toBe(true);
  });

  it('swallows registry failures and timeouts silently without slowing or failing commands', async () => {
    const cacheDir = createTempDir();
    const configDir = createTempDir();
    const catalog = buildFixtureCatalog();

    const { fetch } = createMockFetch(req => {
      if (req.url.startsWith('https://registry.npmjs.org/')) {
        return new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('network down')), 200);
        });
      }
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const out = new MemoryWritable();
    const err = new MemoryWritable();
    const start = Date.now();
    const code = await runCli(['models', 'list'], {
      stdoutIsTTY: true,
      stderrIsTTY: true,
      env: {
        RUNWAYML_API_SECRET: 'key_test_1234567890',
        RUNWAYML_BASE_URL: 'https://api.test.local',
      },
      paths: { cacheDir, configDir },
      fetch,
      stdout: out,
      stderr: err,
      updateCheck: { timeoutMs: 1500 },
    });

    expect(code).toBe(0);
    expect(Date.now() - start).toBeLessThan(150);
    expect(out.toString()).toContain('gen4_image');
    expect(err.toString()).toBe('');

    // Bare `generate` missing --model and early flag validation errors do NOT start a registry fetch
    let earlyErrRegistryCalls = 0;
    const missingModelCode = await runCli(['generate'], {
      stdoutIsTTY: true,
      stderrIsTTY: true,
      env: {},
      paths: { cacheDir: createTempDir(), configDir },
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
      fetch: () => {
        earlyErrRegistryCalls++;
        return Promise.resolve(jsonResponse({ version: '0.9.0' }));
      },
    });
    expect(missingModelCode).toBe(1);
    expect(earlyErrRegistryCalls).toBe(0);

    const incompatibleFlagsCode = await runCli(
      ['generate', '--model', 'gen4_image', '--no-wait', '-o', 'out.png'],
      {
        stdoutIsTTY: true,
        stderrIsTTY: true,
        env: {},
        paths: { cacheDir: createTempDir(), configDir },
        stdout: new MemoryWritable(),
        stderr: new MemoryWritable(),
        fetch: () => {
          earlyErrRegistryCalls++;
          return Promise.resolve(jsonResponse({ version: '0.9.0' }));
        },
      }
    );
    expect(incompatibleFlagsCode).toBe(1);
    expect(earlyErrRegistryCalls).toBe(0);

    // Error path aborts pending registry check so CLI does not hang on error exit
    let abortedOnError = false;
    const errCode = await runCli(['generate', '--model', 'gen4_image'], {
      stdoutIsTTY: true,
      stderrIsTTY: true,
      env: {},
      paths: { cacheDir: createTempDir(), configDir },
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedOnError = true;
            reject(new Error('Aborted'));
          });
        }),
    });
    expect(errCode).toBe(1);
    expect(abortedOnError).toBe(true);
  });

  it('persists throttle cache on registry timeout and preserves newer concurrent cached versions on failure', async () => {
    // 1. Registry timeout (not caller cancel) writes lastCheckedAt so subsequent runs within 24h throttle
    const timeoutCacheDir = createTempDir();
    const configDir = createTempDir();
    const catalog = buildFixtureCatalog();
    const now = 1_700_000_000_000;
    let timeoutRegistryCalls = 0;

    const timeoutFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://registry.npmjs.org/')) {
        timeoutRegistryCalls++;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Timed out')));
        });
      }
      if (url.includes('/v1/model_catalog')) {
        // Slower than the 15ms update-check timeout so the timeout fires while the command is still running
        return new Promise(resolve => setTimeout(() => resolve(jsonResponse(catalog)), 60));
      }
      return Promise.resolve(jsonResponse({}, { status: 404 }));
    };

    const code1 = await runCli(['models', 'list'], {
      stdoutIsTTY: true,
      stderrIsTTY: true,
      env: {
        RUNWAYML_API_SECRET: 'key_test_1234567890',
        RUNWAYML_BASE_URL: 'https://api.test.local',
      },
      paths: { cacheDir: timeoutCacheDir, configDir },
      now: () => now,
      fetch: timeoutFetch,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
      updateCheck: { timeoutMs: 15 },
    });
    expect(code1).toBe(0);
    expect(timeoutRegistryCalls).toBe(1);
    const timeoutCachePath = getUpdateCheckCachePath({
      paths: { cacheDir: timeoutCacheDir },
      env: {},
    });
    expect(readUpdateCheckCache(timeoutCachePath)?.lastCheckedAt).toBe(now);

    // Second invocation within 24h hits the throttle cache and makes 0 additional registry calls
    const code2 = await runCli(['models', 'list'], {
      stdoutIsTTY: true,
      stderrIsTTY: true,
      env: {
        RUNWAYML_API_SECRET: 'key_test_1234567890',
        RUNWAYML_BASE_URL: 'https://api.test.local',
      },
      paths: { cacheDir: timeoutCacheDir, configDir },
      now: () => now + 60_000,
      fetch: timeoutFetch,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
      updateCheck: { timeoutMs: 15 },
    });
    expect(code2).toBe(0);
    expect(timeoutRegistryCalls).toBe(1);

    // 2. Failed concurrent check re-reads disk cache and preserves a newer version written by a sibling process
    const raceCacheDir = createTempDir();
    const raceCachePath = getUpdateCheckCachePath({ paths: { cacheDir: raceCacheDir }, env: {} });
    writeUpdateCheckCache(raceCachePath, {
      lastCheckedAt: now - UPDATE_CHECK_INTERVAL_MS - 1000,
      latestVersion: '0.1.0',
    });

    let rejectB!: (err: Error) => void;
    const handleB = startUpdateCheck(
      {
        stdout: new MemoryWritable(),
        stderr: new MemoryWritable(),
        stdinIsTTY: true,
        stdoutIsTTY: true,
        stderrIsTTY: true,
        quiet: false,
        debug: false,
        env: {},
        paths: { cacheDir: raceCacheDir, configDir },
        now: () => now,
        createClient: () => {
          throw new Error('unused');
        },
        fetch: () =>
          new Promise((_resolve, reject) => {
            rejectB = reject;
          }),
      },
      { currentVersion: '0.1.0', timeoutMs: 1500 }
    );

    // Sibling invocation succeeds and writes newer version 0.4.0 while handleB is still in flight
    writeUpdateCheckCache(raceCachePath, {
      lastCheckedAt: now + 50,
      latestVersion: '0.4.0',
    });

    // Now handleB's fetch fails; it must preserve 0.4.0 instead of overwriting with stale 0.1.0
    rejectB(new Error('network blip'));
    await new Promise(resolve => setTimeout(resolve, 10));
    await handleB.finishAndNotify();

    const finalCache = readUpdateCheckCache(raceCachePath);
    expect(finalCache?.latestVersion).toBe('0.4.0');
    expect(finalCache?.lastCheckedAt).toBe(now + 50);
  });
});
