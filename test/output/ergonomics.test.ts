import { describe, expect, it } from 'vitest';
import { formatCliError, runCli } from '../../src/cli.js';
import { APIConnectionError, APIError } from '../../src/client/runway.js';
import { redactHeaders, redactText, redactUrlForDebug } from '../../src/output/debug.js';
import {
  detectProxyEnvVars,
  extractErrorCause,
  formatCauseSummary,
  formatStorageXmlError,
  getProxyHint,
  redactUrlCredentials,
} from '../../src/output/errors.js';
import {
  buildFixtureCatalog,
  createMockFetch,
  createTempDir,
  jsonResponse,
  MemoryWritable,
} from '../helpers.js';

describe('CLI output ergonomics (auto-JSON, --format, --quiet, --debug)', () => {
  it('auto-selects JSON when stdout is piped (non-TTY) and text when stdout is a TTY, with --format overrides', async () => {
    const cacheDir = createTempDir();
    const configDir = createTempDir();
    const catalog = buildFixtureCatalog();
    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: {
        RUNWAYML_API_SECRET: 'key_test_1234567890',
        RUNWAYML_BASE_URL: 'https://api.test.local',
      },
      paths: { cacheDir, configDir },
      fetch,
    };

    // 1. Piped stdout (stdoutIsTTY: false) -> defaults to valid JSON
    const pipedOut = new MemoryWritable();
    const pipedErr = new MemoryWritable();
    expect(
      await runCli(['models', 'list'], {
        ...baseCtx,
        stdoutIsTTY: false,
        stdout: pipedOut,
        stderr: pipedErr,
      })
    ).toBe(0);
    const parsed = JSON.parse(pipedOut.toString()) as Array<{ model: string }>;
    expect(parsed.some(m => m.model === 'gen4_image')).toBe(true);
    expect(pipedErr.toString()).toBe('');

    // 2. Piped stdout + explicit `--format text` -> forces text output
    const forceTextOut = new MemoryWritable();
    expect(
      await runCli(['models', 'list', '--format', 'text'], {
        ...baseCtx,
        stdoutIsTTY: false,
        stdout: forceTextOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    expect(forceTextOut.toString()).toContain('MODEL');
    expect(forceTextOut.toString()).toContain('gen4_image');

    // 3. TTY stdout -> defaults to text
    const ttyOut = new MemoryWritable();
    expect(
      await runCli(['models', 'list'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: ttyOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    expect(ttyOut.toString()).toContain('MODEL');

    // 4. TTY stdout + global `--format json` before subcommand -> JSON
    const forceJsonOut = new MemoryWritable();
    expect(
      await runCli(['--format', 'json', 'models', 'list'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: forceJsonOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    expect(Array.isArray(JSON.parse(forceJsonOut.toString()))).toBe(true);

    // 5. Invalid --format value and conflicting `--json --format text` fail clearly
    const badFormatErr = new MemoryWritable();
    expect(
      await runCli(['models', 'list', '--format', 'yaml'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: new MemoryWritable(),
        stderr: badFormatErr,
      })
    ).toBe(1);
    expect(badFormatErr.toString()).toContain('Invalid --format value');

    const conflictErr = new MemoryWritable();
    expect(
      await runCli(['models', 'list', '--format', 'text', '--json'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: new MemoryWritable(),
        stderr: conflictErr,
      })
    ).toBe(1);
    expect(conflictErr.toString()).toContain('Cannot combine --json with --format text');

    // 6. Cross-command conflict: global `--json` + subcommand `--format text`
    const crossConflictErr = new MemoryWritable();
    expect(
      await runCli(['--json', 'auth', 'status', '--format', 'text'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: new MemoryWritable(),
        stderr: crossConflictErr,
      })
    ).toBe(1);
    expect(crossConflictErr.toString()).toContain('Cannot combine --json with --format text');
  });

  it('includes validation issues when formatting APIError responses', () => {
    const err = new APIError(
      400,
      {
        error: 'Validation of body failed',
        issues: [
          { path: ['promptText'], message: 'Required' },
          { path: ['duration'], message: 'Expected 5 or 10' },
        ],
      },
      undefined,
      new Headers()
    );
    const formatted = formatCliError(err);
    expect(formatted).toContain('API error (HTTP 400): Validation of body failed');
    expect(formatted).toContain('promptText: Required');
    expect(formatted).toContain('duration: Expected 5 or 10');
  });

  it('suppresses spinners and notices on stderr with -q / --quiet while keeping stdout clean', async () => {
    const cacheDir = createTempDir();
    const configDir = createTempDir();
    const catalog = buildFixtureCatalog();
    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stdoutIsTTY: true,
      stderrIsTTY: false,
      env: {
        RUNWAYML_API_SECRET: 'key_test_1234567890',
        RUNWAYML_BASE_URL: 'https://api.test.local',
      },
      paths: { cacheDir, configDir },
      fetch,
    };

    // Without --quiet, refresh writes spinner lifecycle lines to stderr
    const loudErr = new MemoryWritable();
    expect(
      await runCli(['models', 'refresh'], {
        ...baseCtx,
        stdout: new MemoryWritable(),
        stderr: loudErr,
      })
    ).toBe(0);
    expect(loudErr.toString()).toContain('Refreshing model catalog');

    // With -q, stderr is completely quiet while stdout still prints the summary
    const quietOut = new MemoryWritable();
    const quietErr = new MemoryWritable();
    expect(
      await runCli(['models', 'refresh', '-q'], {
        ...baseCtx,
        stdout: quietOut,
        stderr: quietErr,
      })
    ).toBe(0);
    expect(quietErr.toString()).toBe('');
    expect(quietOut.toString()).toContain('Cached');

    // Works on `generate` too (suppresses dry-run notice and spinner chatter)
    const genOut = new MemoryWritable();
    const genErr = new MemoryWritable();
    expect(
      await runCli(
        [
          'generate',
          '--model',
          'gen4_image',
          '--prompt-text',
          'quiet test',
          '--ratio',
          '1024:1024',
          '--dry-run',
          '--quiet',
        ],
        {
          ...baseCtx,
          stdout: genOut,
          stderr: genErr,
        }
      )
    ).toBe(0);
    expect(genErr.toString()).toBe('');
    expect(genOut.toString()).toContain('POST /v1/text_to_image');
  });

  it('logs HTTP, cache, and auth diagnostics to stderr under --debug while strictly redacting secrets', async () => {
    const cacheDir = createTempDir();
    const configDir = createTempDir();
    const secretKey = 'key_super_secret_token_987654321';
    const catalog = buildFixtureCatalog();

    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog, { headers: { etag: 'W/"dbg-etag-1"' } });
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stdoutIsTTY: false,
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: secretKey, RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir, configDir },
      fetch,
    };

    // First run: cache miss + HTTP call
    const out1 = new MemoryWritable();
    const err1 = new MemoryWritable();
    expect(
      await runCli(['models', 'list', '--debug'], {
        ...baseCtx,
        stdout: out1,
        stderr: err1,
      })
    ).toBe(0);

    // Stdout remains strictly valid JSON even with --debug enabled!
    expect(Array.isArray(JSON.parse(out1.toString()))).toBe(true);

    const debug1 = err1.toString();
    expect(debug1).toContain('[debug] auth:');
    expect(debug1).toContain('[debug] catalog: catalog cache miss');
    expect(debug1).toContain('[debug] http: -> GET https://api.test.local/v1/model_catalog');
    expect(debug1).toContain('[debug] http: <- 200 GET');
    expect(debug1).toContain('etag=W/"dbg-etag-1"');
    expect(debug1).toContain('"authorization":"[REDACTED]"');
    // The actual secret MUST NEVER appear anywhere in stdout or stderr
    expect(debug1).not.toContain(secretKey);
    expect(out1.toString()).not.toContain(secretKey);

    // Second run: cache hit logged on stderr
    const out2 = new MemoryWritable();
    const err2 = new MemoryWritable();
    expect(
      await runCli(['--debug', 'models', 'list'], {
        ...baseCtx,
        stdout: out2,
        stderr: err2,
      })
    ).toBe(0);
    expect(err2.toString()).toContain('[debug] catalog: catalog cache hit');
    expect(err2.toString()).not.toContain(secretKey);
  });

  it('redacts sensitive headers and arbitrary secret patterns directly', () => {
    const safeHeaders = redactHeaders(
      {
        Authorization: 'Bearer key_secret_abc12345',
        'X-Runway-Version': '2024-11-06',
        'X-Api-Key': 'raw_secret_val',
        Cookie: 'session=abc',
      },
      ['key_secret_abc12345']
    );
    expect(safeHeaders.authorization).toBe('[REDACTED]');
    expect(safeHeaders['x-api-key']).toBe('[REDACTED]');
    expect(safeHeaders.cookie).toBe('[REDACTED]');
    expect(safeHeaders['x-runway-version']).toBe('2024-11-06');

    expect(redactText('failed with Bearer tok_xyz123 and key_1234567890')).toBe(
      'failed with Bearer [REDACTED] and [REDACTED]'
    );
    expect(redactUrlCredentials('http://alice:supersecret@proxy.corp:8080/path')).toBe(
      'http://[REDACTED]@proxy.corp:8080/path'
    );
    expect(redactUrlCredentials('http://alice:p@ssword@proxy.corp:8080/path')).toBe(
      'http://[REDACTED]@proxy.corp:8080/path'
    );
    expect(redactUrlForDebug('https://bob:pw123@api.example.com/v1/tasks')).toBe(
      'https://[REDACTED]@api.example.com/v1/tasks'
    );
  });

  it('unwraps nested and AggregateError causes with cycle/depth guards and adds proxy hints without leaking credentials', async () => {
    // 1. Nested cause: APIConnectionError -> TypeError(fetch failed) -> ECONNREFUSED
    const rootCause = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:443'), {
      code: 'ECONNREFUSED',
    });
    const fetchErr = new TypeError('fetch failed', { cause: rootCause });
    const connErr = new APIConnectionError({ cause: fetchErr });

    expect(extractErrorCause(connErr)).toEqual({
      code: 'ECONNREFUSED',
      message: 'connect ECONNREFUSED 10.0.0.5:443',
    });
    expect(formatCliError(connErr)).toContain('API error: Connection error.');
    expect(formatCliError(connErr)).toContain('ECONNREFUSED');
    expect(formatCliError(connErr)).not.toContain('NODE_USE_ENV_PROXY');

    // 2. AggregateError cause (e.g. Node dual-stack connection failure)
    const aggInner = Object.assign(new Error('getaddrinfo ENOTFOUND api.dev.runwayml.com'), {
      code: 'ENOTFOUND',
    });
    const aggErr = new AggregateError([aggInner], 'All promises were rejected');
    const aggConnErr = new APIConnectionError({
      cause: new TypeError('fetch failed', { cause: aggErr }),
    });
    expect(formatCauseSummary(aggConnErr)).toContain('ENOTFOUND');

    // 3. Cyclic cause chain terminates safely without infinite recursion
    const cycleA: Error & { cause?: unknown } = new Error('outer failure');
    const cycleB: Error & { cause?: unknown } = new Error('inner failure');
    cycleA.cause = cycleB;
    cycleB.cause = cycleA;
    expect(formatCauseSummary(cycleA)).toBe('inner failure');

    // 4. Deep cause chain is bounded by MAX_CAUSE_DEPTH
    let deep: Error = new Error('leaf');
    for (let i = 0; i < 25; i++) {
      deep = new Error(`layer-${i}`, { cause: deep });
    }
    expect(formatCauseSummary(deep)).toBeDefined();

    // 5. Proxy env var detection & hint (never leaks proxy credentials)
    const proxyEnv = {
      HTTPS_PROXY: 'http://corpuser:s3cr3tpass@proxy.internal:8080',
      http_proxy: 'http://corpuser:otherpass@proxy.internal:8080',
    };
    expect(detectProxyEnvVars(proxyEnv)).toEqual(['HTTPS_PROXY', 'http_proxy']);
    const hintDefault = getProxyHint(proxyEnv);
    expect(hintDefault).toContain('HTTPS_PROXY, http_proxy');
    expect(hintDefault).toContain('NODE_USE_ENV_PROXY=1');
    expect(hintDefault).not.toContain('s3cr3tpass');
    expect(hintDefault).not.toContain('otherpass');

    const hintWithFlag = getProxyHint({ ...proxyEnv, NODE_USE_ENV_PROXY: '1' });
    expect(hintWithFlag).toContain('NODE_USE_ENV_PROXY=1 is enabled');
    expect(hintWithFlag).not.toContain('s3cr3tpass');

    // Non-connection HTTP 400 API error does NOT emit a proxy hint
    const http400 = new APIError(400, { error: 'Bad request' }, undefined, new Headers());
    expect(formatCliError(http400, proxyEnv)).not.toContain('NODE_USE_ENV_PROXY');

    // Credentials embedded inside an underlying error message are redacted
    const leakCause = Object.assign(
      new Error('proxy connect failed to http://admin:topsecret@proxy.internal:8080'),
      { code: 'ECONNREFUSED' }
    );
    const leakFormatted = formatCliError(
      new APIConnectionError({ cause: new TypeError('fetch failed', { cause: leakCause }) }),
      proxyEnv
    );
    expect(leakFormatted).toContain('http://[REDACTED]@proxy.internal:8080');
    expect(leakFormatted).not.toContain('topsecret');
    expect(leakFormatted).not.toContain('s3cr3tpass');

    // 6. End-to-end CLI command with failing fetch + --debug + HTTPS_PROXY
    const failingFetch: typeof fetch = async () => {
      const tlsErr = Object.assign(
        new Error('unable to connect via http://u:pw999@proxy.internal:8080'),
        { code: 'ECONNREFUSED' }
      );
      throw new TypeError('fetch failed', { cause: tlsErr });
    };
    const errStream = new MemoryWritable();
    const exitCode = await runCli(['models', 'refresh', '--debug'], {
      stdout: new MemoryWritable(),
      stderr: errStream,
      stdoutIsTTY: true,
      stderrIsTTY: false,
      env: {
        RUNWAYML_API_SECRET: 'key_test_1234567890',
        RUNWAYML_BASE_URL: 'https://api.test.local',
        HTTPS_PROXY: 'http://u:pw999@proxy.internal:8080',
      },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch: failingFetch,
    });
    expect(exitCode).toBe(1);
    const stderrText = errStream.toString();
    expect(stderrText).toContain('[debug] http: !! GET');
    expect(stderrText).toContain('ECONNREFUSED');
    expect(stderrText).toContain('NODE_USE_ENV_PROXY=1');
    expect(stderrText).not.toContain('pw999');
  });

  it('formats S3/storage XML errors cleanly without raw XML, RequestId, or HostId (DEV-511)', () => {
    const entityTooSmallXml = `<?xml version="1.0" encoding="UTF-8"?>
<Error>
  <Code>EntityTooSmall</Code>
  <Message>Your proposed upload is smaller than the minimum allowed size</Message>
  <ProposedSize>42</ProposedSize>
  <MinSizeAllowed>512</MinSizeAllowed>
  <RequestId>REQ123456</RequestId>
  <HostId>HOSTSECRET789</HostId>
</Error>`;
    const parsedSmall = formatStorageXmlError(entityTooSmallXml);
    expect(parsedSmall).toBe(
      'EntityTooSmall: Your proposed upload is smaller than the minimum allowed size (file is 42 bytes, minimum is 512 bytes)'
    );

    const apiErr = new APIError(400, { error: entityTooSmallXml }, undefined, new Headers());
    const formatted = formatCliError(apiErr);
    expect(formatted).toContain('API error (HTTP 400): EntityTooSmall:');
    expect(formatted).toContain('minimum is 512 bytes');
    expect(formatted).not.toContain('<Error>');
    expect(formatted).not.toContain('REQ123456');
    expect(formatted).not.toContain('HOSTSECRET789');

    const entityTooLargeXml =
      '<Error><Code>EntityTooLarge</Code><Message>Proposed upload exceeds max</Message><ProposedSize>20971520</ProposedSize><MaxSizeAllowed>10485760</MaxSizeAllowed></Error>';
    expect(formatStorageXmlError(entityTooLargeXml)).toBe(
      'EntityTooLarge: Proposed upload exceeds max (file is 20971520 bytes, maximum is 10485760 bytes)'
    );

    // Credentials embedded inside storage XML <Message> are redacted for both plain Error and APIError
    const credXml =
      '<Error><Code>AccessDenied</Code><Message>Denied for https://alice:s3cr3tpw@s3.example.com/bucket?a=1&amp;b=2 with Bearer tok_secret99</Message></Error>';
    const plainFormatted = formatCliError(new Error(credXml));
    expect(plainFormatted).toContain('AccessDenied:');
    expect(plainFormatted).toContain('https://[REDACTED]@s3.example.com/bucket?a=1&b=2');
    expect(plainFormatted).not.toContain('s3cr3tpw');
    expect(plainFormatted).not.toContain('tok_secret99');

    expect(formatStorageXmlError('Plain error text')).toBeUndefined();
  });
});
