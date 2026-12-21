import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import { applySecretInputChunk } from '../../src/commands/auth.js';
import { requireAuth } from '../../src/config/auth.js';
import { formatTerminalLink } from '../../src/output/format.js';
import {
  buildFixtureCatalog,
  createMockFetch,
  createTempDir,
  jsonResponse,
  MemoryWritable,
} from '../helpers.js';

describe('commands/auth', () => {
  it('logs in, validates key, writes 0600 named-profile config, checks status, and logs out', async () => {
    const configDir = createTempDir();
    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/organization') {
        if (req.headers.authorization === 'Bearer key_valid_1234567890') {
          return jsonResponse({
            creditBalance: 4200,
            tier: { maxMonthlyCreditSpend: 10000, models: {} },
            usage: { models: {} },
          });
        }
        return jsonResponse({ error: 'Invalid API key' }, { status: 401 });
      }
      return jsonResponse({}, { status: 404 });
    });

    // 1. Invalid key rejected and not saved
    const errOut = new MemoryWritable();
    const errStderr = new MemoryWritable();
    const badCode = await runCli(['auth', 'login', '--api-key', 'bad_key'], {
      stdout: errOut,
      stderr: errStderr,
      stderrIsTTY: false,
      env: {},
      paths: { configDir },
      fetch,
    });
    expect(badCode).toBe(1);
    expect(errStderr.toString()).toContain('401 Unauthorized');
    expect(fs.existsSync(path.join(configDir, 'config.json'))).toBe(false);

    // 2. Valid key saved in named-profile config with 0700 dir + 0600 file perms
    const loginOut = new MemoryWritable();
    const loginErr = new MemoryWritable();
    const okCode = await runCli(
      [
        'auth',
        'login',
        '--api-key',
        'key_valid_1234567890',
        '--base-url',
        'https://api.test.local',
        '--json',
      ],
      {
        stdout: loginOut,
        stderr: loginErr,
        stderrIsTTY: false,
        env: {},
        paths: { configDir },
        fetch,
      }
    );
    expect(okCode).toBe(0);
    const loginJson = JSON.parse(loginOut.toString());
    expect(loginJson.authenticated).toBe(true);
    expect(loginJson.profile).toBe('default');
    expect(loginJson.active).toBe(true);
    expect(loginJson.creditBalance).toBe(4200);
    expect(loginJson.maskedKey).toBe('key_va...7890');

    const cfgPath = path.join(configDir, 'config.json');
    expect(fs.statSync(configDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600);
    const savedConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    expect(savedConfig).toEqual({
      currentProfile: 'default',
      profiles: {
        default: {
          apiKey: 'key_valid_1234567890',
          baseURL: 'https://api.test.local',
        },
      },
    });

    // 3. Status reads stored config
    const statusOut = new MemoryWritable();
    const statusCode = await runCli(['auth', 'status', '--json'], {
      stdout: statusOut,
      stderr: new MemoryWritable(),
      stderrIsTTY: false,
      env: {},
      paths: { configDir },
      fetch,
    });
    expect(statusCode).toBe(0);
    const statusJson = JSON.parse(statusOut.toString());
    expect(statusJson.profile).toBe('default');
    expect(statusJson.source).toBe('config');
    expect(statusJson.creditBalance).toBe(4200);

    // 4. Env var overrides stored config (and invalid key returns exit 1 + unauthorized)
    const envStatusOut = new MemoryWritable();
    const envStatusCode = await runCli(['auth', 'status', '--json'], {
      stdout: envStatusOut,
      stderr: new MemoryWritable(),
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'key_env_override_9999' },
      paths: { configDir },
      fetch,
    });
    expect(envStatusCode).toBe(1);
    const envStatusJson = JSON.parse(envStatusOut.toString());
    expect(envStatusJson.configured).toBe(true);
    expect(envStatusJson.authenticated).toBe(false);
    expect(envStatusJson.errorType).toBe('unauthorized');
    expect(envStatusJson.statusCode).toBe(401);
    expect(envStatusJson.source).toBe('env');
    expect(envStatusJson.maskedKey).toBe('key_en...9999');

    // 5. Logout clears stored profile and removes empty config file
    const logoutOut = new MemoryWritable();
    const logoutCode = await runCli(['auth', 'logout', '--json'], {
      stdout: logoutOut,
      stderr: new MemoryWritable(),
      stderrIsTTY: false,
      env: {},
      paths: { configDir },
      fetch,
    });
    expect(logoutCode).toBe(0);
    expect(JSON.parse(logoutOut.toString())).toMatchObject({
      loggedOut: true,
      profile: 'default',
      removedStoredKey: true,
    });
    expect(fs.existsSync(cfgPath)).toBe(false);
  });

  it('manages multiple named profiles, precedence (--profile > RUNWAY_PROFILE > currentProfile > default), and isolated catalog caches', async () => {
    const configDir = createTempDir();
    const cacheDir = createTempDir();
    const catalog = buildFixtureCatalog();

    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/organization') {
        if (req.headers.authorization === 'Bearer key_prod_11111111') {
          return jsonResponse({ creditBalance: 9000 });
        }
        if (req.headers.authorization === 'Bearer key_stage_22222222') {
          return jsonResponse({ creditBalance: 250 });
        }
        return jsonResponse({ error: 'Unauthorized' }, { status: 401 });
      }
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      paths: { configDir, cacheDir },
      fetch,
    };

    // 1. Login to default profile
    const defaultLogin = new MemoryWritable();
    expect(
      await runCli(
        ['auth', 'login', '--api-key', 'key_prod_11111111', '--base-url', 'https://api.prod.local'],
        { ...baseCtx, stdout: defaultLogin, stderr: new MemoryWritable(), env: {} }
      )
    ).toBe(0);
    expect(JSON.parse(defaultLogin.toString())).toMatchObject({
      profile: 'default',
      active: true,
      currentProfile: 'default',
    });

    // 2. Login to staging profile (keeps default as currentProfile)
    const stageLogin = new MemoryWritable();
    expect(
      await runCli(
        [
          'auth',
          'login',
          '--profile',
          'staging',
          '--api-key',
          'key_stage_22222222',
          '--base-url',
          'https://api.stage.local',
        ],
        { ...baseCtx, stdout: stageLogin, stderr: new MemoryWritable(), env: {} }
      )
    ).toBe(0);
    expect(JSON.parse(stageLogin.toString())).toMatchObject({
      profile: 'staging',
      active: false,
      currentProfile: 'default',
    });

    // 3. auth list shows both profiles with default active
    const listOut = new MemoryWritable();
    expect(
      await runCli(['auth', 'list', '--format', 'text'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: listOut,
        stderr: new MemoryWritable(),
        env: {},
      })
    ).toBe(0);
    expect(listOut.toString()).toContain('* default');
    expect(listOut.toString()).toContain('staging');
    expect(listOut.toString()).toContain('https://api.stage.local');

    // 4. Precedence: RUNWAY_PROFILE overrides currentProfile, --profile overrides RUNWAY_PROFILE
    const envProfileOut = new MemoryWritable();
    expect(
      await runCli(['auth', 'status', '--json'], {
        ...baseCtx,
        stdout: envProfileOut,
        stderr: new MemoryWritable(),
        env: { RUNWAY_PROFILE: 'staging' },
      })
    ).toBe(0);
    expect(JSON.parse(envProfileOut.toString())).toMatchObject({
      profile: 'staging',
      profileSource: 'env',
      maskedKey: 'key_st...2222',
      baseURL: 'https://api.stage.local',
      creditBalance: 250,
    });

    const flagProfileOut = new MemoryWritable();
    expect(
      await runCli(['--profile', 'default', 'auth', 'status', '--json'], {
        ...baseCtx,
        stdout: flagProfileOut,
        stderr: new MemoryWritable(),
        env: { RUNWAY_PROFILE: 'staging' },
      })
    ).toBe(0);
    expect(JSON.parse(flagProfileOut.toString())).toMatchObject({
      profile: 'default',
      profileSource: 'flag',
      maskedKey: 'key_pr...1111',
      creditBalance: 9000,
    });

    // 5. Catalog caches are cleanly isolated across profiles
    await runCli(['models', 'list', '--profile', 'default'], {
      ...baseCtx,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
      env: {},
    });
    await runCli(['models', 'list', '--profile', 'staging'], {
      ...baseCtx,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
      env: {},
    });
    const cacheFiles = fs.readdirSync(cacheDir).filter(f => f.startsWith('catalog-'));
    expect(cacheFiles).toHaveLength(2);

    // 6. auth use switches currentProfile and rejects unknown profile
    const badUseErr = new MemoryWritable();
    expect(
      await runCli(['auth', 'use', 'nonexistent'], {
        ...baseCtx,
        stdout: new MemoryWritable(),
        stderr: badUseErr,
        env: {},
      })
    ).toBe(1);
    expect(badUseErr.toString()).toContain('does not exist');

    const useOut = new MemoryWritable();
    expect(
      await runCli(['auth', 'use', 'staging', '--json'], {
        ...baseCtx,
        stdout: useOut,
        stderr: new MemoryWritable(),
        env: {},
      })
    ).toBe(0);
    expect(JSON.parse(useOut.toString()).currentProfile).toBe('staging');

    // 7. Logging out active profile falls back currentProfile to default
    const logoutStage = new MemoryWritable();
    expect(
      await runCli(['auth', 'logout', '--profile', 'staging', '--json'], {
        ...baseCtx,
        stdout: logoutStage,
        stderr: new MemoryWritable(),
        env: {},
      })
    ).toBe(0);
    expect(JSON.parse(logoutStage.toString())).toMatchObject({
      loggedOut: true,
      profile: 'staging',
      removedStoredKey: true,
      currentProfile: 'default',
    });

    // 8. Explicit --profile overrides RUNWAYML_API_SECRET and fails if profile does not exist
    const overrideEnvOut = new MemoryWritable();
    expect(
      await runCli(['--profile', 'default', 'auth', 'status', '--json'], {
        ...baseCtx,
        stdout: overrideEnvOut,
        stderr: new MemoryWritable(),
        env: { RUNWAYML_API_SECRET: 'key_env_override_9999' },
      })
    ).toBe(0);
    expect(JSON.parse(overrideEnvOut.toString())).toMatchObject({
      profile: 'default',
      profileSource: 'flag',
      source: 'config',
      maskedKey: 'key_pr...1111',
    });

    expect(() =>
      requireAuth({
        configDir,
        env: { RUNWAYML_API_SECRET: 'key_env_override_9999' },
        profile: 'ghost',
      })
    ).toThrow('Profile "ghost" not found');

    // 9. Missing explicit profile fails cleanly with actionable message
    const missingErr = new MemoryWritable();
    expect(
      await runCli(['models', 'list', '--profile', 'ghost'], {
        ...baseCtx,
        stdout: new MemoryWritable(),
        stderr: missingErr,
        env: {},
      })
    ).toBe(1);
    expect(missingErr.toString()).toContain('Profile "ghost" not found');
  });

  it('persists non-default RUNWAYML_BASE_URL on login, warns on auth use when env overrides, and rejects --api-key-stdin on TTY', async () => {
    const configDir = createTempDir();
    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/organization') {
        return jsonResponse({ creditBalance: 123 });
      }
      return jsonResponse({}, { status: 404 });
    });

    // 1. Login with RUNWAYML_BASE_URL saves that baseURL into the profile
    const loginErr = new MemoryWritable();
    expect(
      await runCli(['auth', 'login', '--profile', 'staging', '--api-key', 'key_stage_33333333'], {
        stdout: new MemoryWritable(),
        stderr: loginErr,
        stdoutIsTTY: true,
        stderrIsTTY: false,
        env: { RUNWAYML_BASE_URL: 'https://api.staging.runwayml.com' },
        paths: { configDir },
        fetch,
      })
    ).toBe(0);
    expect(loginErr.toString()).toContain('Saved RUNWAYML_BASE_URL');
    const saved = JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8'));
    expect(saved.profiles.staging.baseURL).toBe('https://api.staging.runwayml.com');

    // 2. auth use warns on stderr when RUNWAYML_API_SECRET or RUNWAY_PROFILE is set
    const useErr = new MemoryWritable();
    expect(
      await runCli(['auth', 'use', 'staging'], {
        stdout: new MemoryWritable(),
        stderr: useErr,
        stdoutIsTTY: true,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'key_env_1234', RUNWAY_PROFILE: 'other' },
        paths: { configDir },
        fetch,
      })
    ).toBe(0);
    expect(useErr.toString()).toContain('RUNWAYML_API_SECRET and RUNWAY_PROFILE');

    // 3. --api-key-stdin on an interactive TTY fails fast instead of hanging
    const ttyErr = new MemoryWritable();
    expect(
      await runCli(['auth', 'login', '--api-key-stdin'], {
        stdout: new MemoryWritable(),
        stderr: ttyErr,
        stdinIsTTY: true,
        stderrIsTTY: false,
        env: {},
        paths: { configDir },
        fetch,
      })
    ).toBe(1);
    expect(ttyErr.toString()).toContain('Cannot use --api-key-stdin in an interactive terminal');
  });

  it('fails fast without hanging when stdin is non-interactive and no key flag is passed', async () => {
    const configDir = createTempDir();
    const stderr = new MemoryWritable();
    const code = await runCli(['auth', 'login'], {
      stdout: new MemoryWritable(),
      stderr,
      stdinIsTTY: false,
      stderrIsTTY: false,
      env: {},
      paths: { configDir },
    });
    expect(code).toBe(1);
    expect(stderr.toString()).toContain('--api-key-stdin');
    expect(stderr.toString()).toContain('RUNWAYML_API_SECRET');
  });

  it('reads API key from stdin with --api-key-stdin and rejects combining with --api-key', async () => {
    const configDir = createTempDir();
    const { fetch } = createMockFetch(req => {
      if (
        req.path === '/v1/organization' &&
        req.headers.authorization === 'Bearer key_from_stdin_999'
      ) {
        return jsonResponse({ creditBalance: 100 });
      }
      return jsonResponse({ error: 'Unauthorized' }, { status: 401 });
    });

    const conflictErr = new MemoryWritable();
    const conflictCode = await runCli(['auth', 'login', '--api-key', 'key_a', '--api-key-stdin'], {
      stdout: new MemoryWritable(),
      stderr: conflictErr,
      stdinIsTTY: false,
      stderrIsTTY: false,
      env: {},
      paths: { configDir },
      fetch,
    });
    expect(conflictCode).toBe(1);
    expect(conflictErr.toString()).toContain('Cannot specify both');

    const out = new MemoryWritable();
    const code = await runCli(['auth', 'login', '--api-key-stdin', '--json'], {
      stdout: out,
      stderr: new MemoryWritable(),
      stdinIsTTY: false,
      stderrIsTTY: false,
      env: {},
      paths: { configDir },
      readStdin: () => '  key_from_stdin_999\n',
      fetch,
    });
    expect(code).toBe(0);
    expect(JSON.parse(out.toString())).toMatchObject({
      authenticated: true,
      maskedKey: 'key_fr..._999',
      creditBalance: 100,
    });
  });

  it('handles bracketed paste, backspace, Enter, and Ctrl+C in masked secret input', () => {
    const pasted = applySecretInputChunk('', '\x1b[200~key_abc123\x1b[201~');
    expect(pasted).toEqual({
      buffer: 'key_abc123',
      echo: '**********',
      done: false,
      aborted: false,
    });

    const edited = applySecretInputChunk(pasted.buffer, '\x7f4\r');
    expect(edited).toEqual({
      buffer: 'key_abc124',
      echo: '\b \b*\n',
      done: true,
      aborted: false,
    });

    const aborted = applySecretInputChunk('key_abc', '\x03');
    expect(aborted).toEqual({
      buffer: 'key_abc',
      echo: '\n',
      done: true,
      aborted: true,
    });
  });

  it('formats OSC 8 clickable hyperlinks on TTY and plain URLs on non-TTY', () => {
    const ttyLink = formatTerminalLink('https://dev.runwayml.com', { isTTY: true });
    expect(ttyLink).toContain('\u001b]8;;https://dev.runwayml.com\u0007');
    expect(ttyLink).toContain('https://dev.runwayml.com');
    expect(ttyLink.endsWith('\u001b]8;;\u0007')).toBe(true);

    expect(formatTerminalLink('https://dev.runwayml.com', { isTTY: false })).toBe(
      'https://dev.runwayml.com'
    );
  });

  it('distinguishes configured vs verified auth and returns proper exit codes across all 4 auth status states', async () => {
    const configDir = createTempDir();

    // State 1: No key configured -> exit 1 (both JSON and text)
    const noKeyJsonOut = new MemoryWritable();
    expect(
      await runCli(['auth', 'status', '--json'], {
        stdout: noKeyJsonOut,
        stderr: new MemoryWritable(),
        stderrIsTTY: false,
        env: {},
        paths: { configDir },
      })
    ).toBe(1);
    expect(JSON.parse(noKeyJsonOut.toString())).toMatchObject({
      configured: false,
      authenticated: false,
      source: 'none',
    });

    const noKeyTextOut = new MemoryWritable();
    expect(
      await runCli(['auth', 'status', '--format', 'text'], {
        stdout: noKeyTextOut,
        stderr: new MemoryWritable(),
        stdoutIsTTY: true,
        stderrIsTTY: false,
        env: {},
        paths: { configDir },
      })
    ).toBe(1);
    expect(noKeyTextOut.toString()).toContain('Configured:    no');
    expect(noKeyTextOut.toString()).toContain('Authenticated: no');

    // State 2: Valid key (200 OK) -> exit 0 (both JSON and text)
    const { fetch: okFetch } = createMockFetch(req => {
      if (req.path === '/v1/organization') {
        return jsonResponse({ creditBalance: 750 });
      }
      return jsonResponse({}, { status: 404 });
    });

    const okJsonOut = new MemoryWritable();
    expect(
      await runCli(['auth', 'status', '--json'], {
        stdout: okJsonOut,
        stderr: new MemoryWritable(),
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'key_good_12345678' },
        paths: { configDir },
        fetch: okFetch,
      })
    ).toBe(0);
    expect(JSON.parse(okJsonOut.toString())).toMatchObject({
      configured: true,
      authenticated: true,
      creditBalance: 750,
    });

    const okTextOut = new MemoryWritable();
    expect(
      await runCli(['auth', 'status', '--format', 'text'], {
        stdout: okTextOut,
        stderr: new MemoryWritable(),
        stdoutIsTTY: true,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'key_good_12345678' },
        paths: { configDir },
        fetch: okFetch,
      })
    ).toBe(0);
    expect(okTextOut.toString()).toContain('Configured:    yes (env)');
    expect(okTextOut.toString()).toContain('Authenticated: yes (verified)');
    expect(okTextOut.toString()).toContain('Credits:       750');

    // State 3: Invalid/revoked key (401 & 403) -> exit 1 (both JSON and text)
    for (const status of [401, 403] as const) {
      const { fetch: authErrFetch } = createMockFetch(() =>
        jsonResponse({ error: 'Unauthorized' }, { status })
      );
      const errJsonOut = new MemoryWritable();
      expect(
        await runCli(['auth', 'status', '--json'], {
          stdout: errJsonOut,
          stderr: new MemoryWritable(),
          stderrIsTTY: false,
          env: { RUNWAYML_API_SECRET: 'key_revoked_12345678' },
          paths: { configDir },
          fetch: authErrFetch,
        })
      ).toBe(1);
      expect(JSON.parse(errJsonOut.toString())).toMatchObject({
        configured: true,
        authenticated: false,
        errorType: 'unauthorized',
        statusCode: status,
      });

      const errTextOut = new MemoryWritable();
      const errTextErr = new MemoryWritable();
      expect(
        await runCli(['auth', 'status', '--format', 'text'], {
          stdout: errTextOut,
          stderr: errTextErr,
          stdoutIsTTY: true,
          stderrIsTTY: false,
          env: { RUNWAYML_API_SECRET: 'key_revoked_12345678' },
          paths: { configDir },
          fetch: authErrFetch,
        })
      ).toBe(1);
      expect(errTextOut.toString()).toContain('Configured:    yes (env)');
      expect(errTextOut.toString()).toContain(`HTTP ${status}`);
      expect(errTextErr.toString()).toContain(`HTTP ${status}`);
    }

    // State 4: Unreachable API (network error) -> exit 1 with DEV-500 cause + proxy hint
    const offlineFetch: typeof fetch = async () => {
      const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
        code: 'ECONNREFUSED',
      });
      throw new TypeError('fetch failed', { cause });
    };
    const proxyEnv = {
      RUNWAYML_API_SECRET: 'key_offline_12345678',
      HTTPS_PROXY: 'http://user:proxysecret@proxy.corp:8080',
    };

    const netJsonOut = new MemoryWritable();
    const netJsonErr = new MemoryWritable();
    expect(
      await runCli(['auth', 'status', '--json'], {
        stdout: netJsonOut,
        stderr: netJsonErr,
        stderrIsTTY: false,
        env: proxyEnv,
        paths: { configDir },
        fetch: offlineFetch,
      })
    ).toBe(1);
    const netJson = JSON.parse(netJsonOut.toString());
    expect(netJson).toMatchObject({
      configured: true,
      authenticated: false,
      errorType: 'network',
    });
    expect(netJson.error).toContain('ECONNREFUSED');
    expect(netJson.hint).toContain('HTTPS_PROXY');
    expect(netJson.hint).toContain('NODE_USE_ENV_PROXY=1');
    expect(JSON.stringify(netJson)).not.toContain('proxysecret');
    expect(netJsonErr.toString()).toBe('');

    const netTextOut = new MemoryWritable();
    const netTextErr = new MemoryWritable();
    expect(
      await runCli(['auth', 'status', '--format', 'text'], {
        stdout: netTextOut,
        stderr: netTextErr,
        stdoutIsTTY: true,
        stderrIsTTY: false,
        env: proxyEnv,
        paths: { configDir },
        fetch: offlineFetch,
      })
    ).toBe(1);
    expect(netTextOut.toString()).toContain('Configured:    yes (env)');
    expect(netTextOut.toString()).toContain('Authenticated: unverified (API unreachable)');
    expect(netTextErr.toString()).toContain('ECONNREFUSED');
    expect(netTextErr.toString()).toContain('NODE_USE_ENV_PROXY=1');
    expect(netTextErr.toString()).not.toContain('proxysecret');

    // auth login connection failure also surfaces underlying cause + proxy hint
    const loginErr = new MemoryWritable();
    expect(
      await runCli(['auth', 'login', '--api-key', 'key_offline_12345678'], {
        stdout: new MemoryWritable(),
        stderr: loginErr,
        stderrIsTTY: false,
        env: { HTTPS_PROXY: 'http://user:proxysecret@proxy.corp:8080' },
        paths: { configDir },
        fetch: offlineFetch,
      })
    ).toBe(1);
    expect(loginErr.toString()).toContain('ECONNREFUSED');
    expect(loginErr.toString()).toContain('NODE_USE_ENV_PROXY=1');
    expect(loginErr.toString()).not.toContain('proxysecret');
  });
});
