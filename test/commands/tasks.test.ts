import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import { createRunwayClient, TaskAbortedError, TaskTimeoutError } from '../../src/client/runway.js';
import { resolveOutputPaths } from '../../src/output/download.js';
import { formatTaskSummary } from '../../src/output/format.js';
import { createMockFetch, createTempDir, jsonResponse, MemoryWritable } from '../helpers.js';

describe('commands/tasks', () => {
  it('supports tasks get, tasks wait with output download, and tasks cancel', async () => {
    const outDir = createTempDir();
    let pollCount = 0;

    const { fetch, requests } = createMockFetch(req => {
      if (req.method === 'GET' && req.path === '/v1/tasks/task-123') {
        pollCount++;
        if (pollCount === 1) {
          return jsonResponse({
            id: 'task-123',
            status: 'RUNNING',
            progress: 0.5,
            createdAt: '2026-01-01T00:00:00Z',
            estimatedCost: { credits: 50 },
          });
        }
        return jsonResponse({
          id: 'task-123',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          cost: { credits: 50 },
          output: ['https://cdn.test.local/video.mp4'],
        });
      }
      if (req.method === 'GET' && req.url === 'https://cdn.test.local/video.mp4') {
        return new Response('fake-mp4-bytes', { status: 200 });
      }
      if (req.method === 'DELETE' && req.path === '/v1/tasks/task-123') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      pollIntervalMs: 1,
      jitterMs: 0,
      fetch,
    };

    // 1. tasks get
    const getOut = new MemoryWritable();
    const getCode = await runCli(['tasks', 'get', 'task-123', '--json'], {
      ...baseCtx,
      stdout: getOut,
      stderr: new MemoryWritable(),
    });
    expect(getCode).toBe(0);
    expect(JSON.parse(getOut.toString()).status).toBe('RUNNING');

    // 2. tasks wait -o <file> --json
    pollCount = 0;
    const outputFile = path.join(outDir, 'result.mp4');
    const waitOut = new MemoryWritable();
    const waitErr = new MemoryWritable();
    const waitCode = await runCli(['tasks', 'wait', 'task-123', '-o', outputFile, '--json'], {
      ...baseCtx,
      stdout: waitOut,
      stderr: waitErr,
    });
    expect(waitCode).toBe(0);
    expect(waitErr.toString()).toBe(''); // --json suppresses stderr chatter
    const waitJson = JSON.parse(waitOut.toString());
    expect(waitJson.status).toBe('SUCCEEDED');
    expect(waitJson.localFiles).toEqual([outputFile]);
    expect(fs.readFileSync(outputFile, 'utf8')).toBe('fake-mp4-bytes');

    // 3. tasks cancel
    const cancelOut = new MemoryWritable();
    const cancelCode = await runCli(['tasks', 'cancel', 'task-123', '--json'], {
      ...baseCtx,
      stdout: cancelOut,
      stderr: new MemoryWritable(),
    });
    expect(cancelCode).toBe(0);
    expect(JSON.parse(cancelOut.toString())).toEqual({ id: 'task-123', cancelled: true });
    expect(requests.some(r => r.method === 'DELETE' && r.path === '/v1/tasks/task-123')).toBe(true);
  });

  it('auto-names multiple outputs when -o points to a file stem or directory', async () => {
    const outDir = createTempDir();
    const { fetch } = createMockFetch(req => {
      if (req.method === 'GET' && req.path === '/v1/tasks/task-multi') {
        return jsonResponse({
          id: 'task-multi',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          cost: { credits: 10 },
          output: ['https://cdn.test.local/frame-a.png', 'https://cdn.test.local/frame-b.png'],
        });
      }
      if (req.url.endsWith('frame-a.png')) {
        return new Response('img-a', { status: 200 });
      }
      if (req.url.endsWith('frame-b.png')) {
        return new Response('img-b', { status: 200 });
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      pollIntervalMs: 1,
      jitterMs: 0,
      fetch,
    };

    const stemPath = path.join(outDir, 'layer.png');
    const out1 = new MemoryWritable();
    const code1 = await runCli(['tasks', 'wait', 'task-multi', '-o', stemPath, '--json'], {
      ...baseCtx,
      stdout: out1,
      stderr: new MemoryWritable(),
    });
    expect(code1).toBe(0);
    const json1 = JSON.parse(out1.toString());
    expect(json1.localFiles).toEqual([
      path.join(outDir, 'layer-1.png'),
      path.join(outDir, 'layer-2.png'),
    ]);
    expect(fs.readFileSync(path.join(outDir, 'layer-1.png'), 'utf8')).toBe('img-a');
    expect(fs.readFileSync(path.join(outDir, 'layer-2.png'), 'utf8')).toBe('img-b');

    const subDir = path.join(outDir, 'downloads');
    const out2 = new MemoryWritable();
    const code2 = await runCli(['tasks', 'wait', 'task-multi', '-o', `${subDir}/`, '--json'], {
      ...baseCtx,
      stdout: out2,
      stderr: new MemoryWritable(),
    });
    expect(code2).toBe(0);
    const json2 = JSON.parse(out2.toString());
    expect(json2.localFiles).toEqual([
      path.join(subDir, 'frame-a.png'),
      path.join(subDir, 'frame-b.png'),
    ]);
  });

  it('writes downloads atomically via .tmp, cleans up partial downloads on failure, strips signed query tokens, and enforces timeout', async () => {
    const outDir = createTempDir();

    // 1. Stream fails mid-download -> neither final file nor .tmp file is left behind
    const destPath = path.join(outDir, 'broken.mp4');
    const brokenClient = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      maxRetries: 0,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('partial-bytes'));
              controller.error(new Error('connection reset'));
            },
          }),
          { status: 200 }
        ),
    });

    await expect(
      brokenClient.downloadFile('https://cdn.test.local/video.mp4?expires=1700000000', destPath)
    ).rejects.toThrow();
    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.readdirSync(outDir)).toEqual([]);

    // Existing destination file is preserved untouched if a same-dir staged download fails
    const existingPath = path.join(outDir, 'existing.mp4');
    fs.writeFileSync(existingPath, 'original-content');
    await expect(
      brokenClient.downloadFile('https://cdn.test.local/video.mp4?expires=1700000000', existingPath)
    ).rejects.toThrow();
    expect(fs.readFileSync(existingPath, 'utf8')).toBe('original-content');
    expect(fs.readdirSync(outDir)).toEqual(['existing.mp4']);

    // 2. HTTP error strips query string parameters from error message
    const errClient = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      maxRetries: 0,
      fetch: async () => new Response('Forbidden', { status: 403, statusText: 'Forbidden' }),
    });

    const signedUrl = 'https://cdn.test.local/out/video.mp4?expires=1700000000&sig=redacted-value';
    await expect(errClient.downloadFile(signedUrl, destPath)).rejects.toThrow(
      'Failed to download https://cdn.test.local/out/video.mp4: HTTP 403'
    );

    try {
      await errClient.downloadFile(signedUrl, destPath);
    } catch (err) {
      expect(String(err)).not.toContain('redacted-value');
    }

    // 3. Stalled download aborts on timeoutMs
    const slowClient = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      maxRetries: 0,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
        }),
    });

    await expect(
      slowClient.downloadFile('https://cdn.test.local/slow.mp4?sig=abc', destPath, {
        timeoutMs: 25,
      })
    ).rejects.toThrow('Timed out after 0.025s downloading https://cdn.test.local/slow.mp4');

    // 4. Oversized downloadFile timeout (> 2^31-1 ms) is clamped and does not overflow setTimeout
    const clampedDest = path.join(outDir, 'clamped.mp4');
    const clampedClient = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      maxRetries: 0,
      fetch: async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
        return new Response('clamped-bytes', { status: 200 });
      },
    });
    await clampedClient.downloadFile('https://cdn.test.local/clamped.mp4', clampedDest, {
      timeoutMs: 2_147_484_000,
    });
    expect(fs.readFileSync(clampedDest, 'utf8')).toBe('clamped-bytes');
  });

  it('retries transient poll errors (502 / network blips) without aborting wait', async () => {
    let attempts = 0;
    const { fetch } = createMockFetch(req => {
      if (req.method === 'GET' && req.path === '/v1/tasks/task-flaky') {
        attempts++;
        if (attempts === 1) {
          return new Response('Bad Gateway', { status: 502 });
        }
        if (attempts === 2) {
          throw new TypeError('fetch failed');
        }
        return jsonResponse({
          id: 'task-flaky',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          output: ['https://cdn.test.local/ok.mp4'],
        });
      }
      return jsonResponse({}, { status: 404 });
    });

    const client = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      maxRetries: 0,
      fetch,
    });

    const task = await client.pollTask('task-flaky', {
      pollIntervalMs: 1,
      jitterMs: 0,
      timeoutMs: 5000,
    });
    expect(task.status).toBe('SUCCEEDED');
    expect(attempts).toBe(3);

    // pollTask passes maxRetries: 0 so CLI retries do not multiply with default SDK retries,
    // while standalone retrieveTask preserves default SDK retries.
    let poll502Hits = 0;
    let get502Hits = 0;
    const defaultRetryClient = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      fetch: async input => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/v1/tasks/task-always-502')) {
          poll502Hits++;
          return new Response('Bad Gateway', { status: 502 });
        }
        if (url.includes('/v1/tasks/task-get-retry')) {
          get502Hits++;
          if (get502Hits === 1) {
            return new Response('Bad Gateway', {
              status: 502,
              headers: { 'retry-after-ms': '1' },
            });
          }
          return jsonResponse({
            id: 'task-get-retry',
            status: 'RUNNING',
            createdAt: '2026-01-01T00:00:00Z',
          });
        }
        return jsonResponse({}, { status: 404 });
      },
    });

    await expect(
      defaultRetryClient.pollTask('task-always-502', {
        pollIntervalMs: 1,
        jitterMs: 0,
        maxTransientErrors: 2,
        timeoutMs: 5000,
      })
    ).rejects.toThrow();
    expect(poll502Hits).toBe(3); // 1 initial + 2 CLI retries (no SDK retry multiplication)

    const retrieved = await defaultRetryClient.retrieveTask('task-get-retry');
    expect(retrieved.id).toBe('task-get-retry');
    expect(get502Hits).toBe(2); // standalone retrieveTask keeps default SDK retry behavior
  });

  it('deduplicates directory outputs case-insensitively without suffix collisions and preserves path whitespace', () => {
    const outDir = createTempDir();

    // Preserves leading/trailing whitespace on explicit single-output paths
    const spaced = path.join(outDir, ' report.mp4');
    expect(resolveOutputPaths(['https://cdn.test.local/video.mp4'], spaced)).toEqual([spaced]);

    // Case-insensitive collision avoidance
    const caseTargets = resolveOutputPaths(
      ['https://cdn.test.local/a/Frame.png', 'https://cdn.test.local/b/frame.png'],
      `${outDir}/`
    );
    expect(new Set(caseTargets.map(p => p.toLowerCase())).size).toBe(2);

    // Avoids colliding with an already-assigned indexed filename
    const order1 = resolveOutputPaths(
      [
        'https://cdn.test.local/1/frame.png',
        'https://cdn.test.local/2/frame-3.png',
        'https://cdn.test.local/3/frame.png',
      ],
      `${outDir}/`
    );
    expect(new Set(order1.map(p => p.toLowerCase())).size).toBe(3);

    const order2 = resolveOutputPaths(
      [
        'https://cdn.test.local/1/frame-3.png',
        'https://cdn.test.local/2/frame.png',
        'https://cdn.test.local/3/frame.png',
      ],
      `${outDir}/`
    );
    expect(new Set(order2.map(p => p.toLowerCase())).size).toBe(3);

    // Avoids overwriting pre-existing files on disk (case-insensitively) and keeps clean name when unused
    const diskDir = createTempDir();
    expect(resolveOutputPaths(['https://cdn.test.local/a/output.mp4'], `${diskDir}/`)).toEqual([
      path.join(diskDir, 'output.mp4'),
    ]);
    fs.writeFileSync(path.join(diskDir, 'OUTPUT.MP4'), 'first-task');
    fs.writeFileSync(path.join(diskDir, 'output-1.mp4'), 'second-task');
    const nextTargets = resolveOutputPaths(
      ['https://cdn.test.local/b/output.mp4', 'https://cdn.test.local/c/output.mp4'],
      `${diskDir}/`
    );
    expect(nextTargets).toEqual([
      path.join(diskDir, 'output-2.mp4'),
      path.join(diskDir, 'output-3.mp4'),
    ]);
  });

  it('redacts signed download query parameters under --debug and handles poll abort/timeout/quiet cleanly', async () => {
    const outDir = createTempDir();

    // 1. --debug redacts signed CDN query parameters
    const { fetch: dbgFetch } = createMockFetch(req => {
      if (req.method === 'GET' && req.path === '/v1/tasks/task-dbg') {
        return jsonResponse({
          id: 'task-dbg',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          output: ['https://cdn.test.local/out/clip.mp4?expires=1700000000&sig=top-secret-val'],
        });
      }
      if (req.url.startsWith('https://cdn.test.local/out/clip.mp4')) {
        return new Response('video-bytes', { status: 200 });
      }
      return jsonResponse({}, { status: 404 });
    });

    const dbgErr = new MemoryWritable();
    const dbgCode = await runCli(
      ['tasks', 'wait', 'task-dbg', '-o', path.join(outDir, 'clip.mp4'), '--debug', '--json'],
      {
        stdout: new MemoryWritable(),
        stderr: dbgErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir: createTempDir() },
        pollIntervalMs: 1,
        jitterMs: 0,
        fetch: dbgFetch,
      }
    );
    expect(dbgCode).toBe(0);
    expect(dbgErr.toString()).toContain('https://cdn.test.local/out/clip.mp4?[REDACTED]');
    expect(dbgErr.toString()).not.toContain('top-secret-val');

    // 2. Abort triggered during an in-flight poll throws TaskAbortedError even if response resolves
    const abortController = new AbortController();
    const abortClient = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      maxRetries: 0,
      fetch: async () => {
        abortController.abort();
        return jsonResponse({
          id: 'task-abort',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          output: ['https://cdn.test.local/a.mp4'],
        });
      },
    });
    await expect(
      abortClient.pollTask('task-abort', {
        timeoutMs: 5000,
        pollIntervalMs: 1,
        jitterMs: 0,
        signal: abortController.signal,
      })
    ).rejects.toBeInstanceOf(TaskAbortedError);

    // 3. In-flight poll running past deadline throws TaskTimeoutError
    const slowPollClient = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      maxRetries: 0,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
        }),
    });
    await expect(
      slowPollClient.pollTask('task-slow', {
        timeoutMs: 25,
        pollIntervalMs: 1,
        jitterMs: 0,
      })
    ).rejects.toBeInstanceOf(TaskTimeoutError);

    // 4. Unexpected 404 error prints once (not twice) and --quiet suppresses timeout hints
    const errOut = new MemoryWritable();
    const errStderr = new MemoryWritable();
    const errCode = await runCli(['tasks', 'wait', 'missing-id', '--format', 'text'], {
      stdout: errOut,
      stderr: errStderr,
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch: async () => jsonResponse({ error: 'Task not found' }, { status: 404 }),
    });
    expect(errCode).toBe(1);
    const occurrences = errStderr.toString().match(/Task not found/g) ?? [];
    expect(occurrences.length).toBe(1);

    // Fractional CLI --timeout is rejected cleanly; TaskTimeoutError still formats sub-second ms
    expect(new TaskTimeoutError('task-sub', 20).message).toContain('0.02s');
    const fracErr = new MemoryWritable();
    const fracCode = await runCli(['tasks', 'wait', 'task-timeout', '--timeout', '0.02'], {
      stdout: new MemoryWritable(),
      stderr: fracErr,
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch: async () => jsonResponse({}),
    });
    expect(fracCode).toBe(1);
    expect(fracErr.toString()).toContain('whole number of seconds');

    let quietNow = 1_000_000;
    const quietStderr = new MemoryWritable();
    const quietCode = await runCli(
      ['tasks', 'wait', 'task-timeout', '--timeout', '1', '--quiet', '--format', 'text'],
      {
        stdout: new MemoryWritable(),
        stderr: quietStderr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir: createTempDir() },
        pollIntervalMs: 1,
        jitterMs: 0,
        now: () => quietNow,
        fetch: async () => {
          quietNow += 1500;
          return jsonResponse({
            id: 'task-timeout',
            status: 'RUNNING',
            createdAt: '2026-01-01T00:00:00Z',
          });
        },
      }
    );
    expect(quietCode).toBe(4);
    expect(quietStderr.toString()).toBe('');
  });

  it('handles oversized poll timeouts, empty -o paths, JSON timeout details, and concurrent download abort settlement', async () => {
    // 1. Oversized timeout (> 2^31-1 ms) does not overflow setTimeout and abort immediately
    const bigTimeoutClient = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      maxRetries: 0,
      fetch: async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
        return jsonResponse({
          id: 'task-big-timeout',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          output: [],
        });
      },
    });
    const bigTask = await bigTimeoutClient.pollTask('task-big-timeout', {
      timeoutMs: 2_147_484 * 1000,
      pollIntervalMs: 1,
      jitterMs: 0,
    });
    expect(bigTask.status).toBe('SUCCEEDED');

    // 2. Empty -o "" is rejected immediately instead of silently skipping download
    const emptyOutErr = new MemoryWritable();
    const emptyOutCode = await runCli(['tasks', 'wait', 'task-1', '-o', ''], {
      stdout: new MemoryWritable(),
      stderr: emptyOutErr,
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch: async () => jsonResponse({}),
    });
    expect(emptyOutCode).toBe(1);
    expect(emptyOutErr.toString()).toContain('--output path cannot be empty');
    expect(emptyOutErr.toString()).not.toContain('Error: Error:');

    // 2b. Ctrl+C while an in-flight poll returns SUCCEEDED must not claim task is running or suggest cancel
    let sigintCb: (() => void) | undefined;
    const termAbortErr = new MemoryWritable();
    const termAbortCode = await runCli(['tasks', 'wait', 'task-done-race', '--format', 'text'], {
      stdout: new MemoryWritable(),
      stderr: termAbortErr,
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      pollIntervalMs: 1,
      jitterMs: 0,
      onSigint: cb => {
        sigintCb = cb;
        return () => {};
      },
      fetch: async () => {
        sigintCb?.();
        return jsonResponse({
          id: 'task-done-race',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          output: ['https://cdn.test.local/done.mp4'],
        });
      },
    });
    expect(termAbortCode).toBe(130);
    expect(termAbortErr.toString()).toContain('already succeeded');
    expect(termAbortErr.toString()).toContain('runway tasks get task-done-race');
    expect(termAbortErr.toString()).not.toContain('tasks status');
    expect(termAbortErr.toString()).not.toContain('still running');
    expect(termAbortErr.toString()).not.toContain('tasks cancel');

    // 2b-ii. Ctrl+C before first poll completes does not claim task is running and suggests tasks get
    let earlySigintCb: (() => void) | undefined;
    const earlyAbortErr = new MemoryWritable();
    const earlyAbortCode = await runCli(['tasks', 'wait', 'task-early-abort', '--format', 'text'], {
      stdout: new MemoryWritable(),
      stderr: earlyAbortErr,
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      pollIntervalMs: 1,
      jitterMs: 0,
      onSigint: cb => {
        earlySigintCb = cb;
        return () => {};
      },
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
          setTimeout(() => earlySigintCb?.(), 5);
        }),
    });
    expect(earlyAbortCode).toBe(130);
    expect(earlyAbortErr.toString()).toContain('before status was fetched');
    expect(earlyAbortErr.toString()).toContain('runway tasks get task-early-abort');
    expect(earlyAbortErr.toString()).not.toContain('still running');

    // 2c. In-flight poll returning SUCCEEDED right as timeout elapses returns the succeeded task
    const boundaryClient = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      maxRetries: 0,
      fetch: async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return jsonResponse({
          id: 'task-boundary',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          output: ['https://cdn.test.local/boundary.mp4'],
        });
      },
    });
    const boundaryTask = await boundaryClient.pollTask('task-boundary', {
      timeoutMs: 10,
      pollIntervalMs: 1,
      jitterMs: 0,
    });
    expect(boundaryTask.status).toBe('SUCCEEDED');

    // 3. --json timeout emits structured timeout JSON on stdout and exits with code 4 (with & without --quiet)
    let jsonTimeoutNow = 1_000_000;
    const jsonTimeoutOut = new MemoryWritable();
    const jsonTimeoutErr = new MemoryWritable();
    const jsonTimeoutCode = await runCli(
      ['tasks', 'wait', 'task-json-to', '--timeout', '1', '--json'],
      {
        stdout: jsonTimeoutOut,
        stderr: jsonTimeoutErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir: createTempDir() },
        pollIntervalMs: 1,
        jitterMs: 0,
        now: () => jsonTimeoutNow,
        fetch: async () => {
          jsonTimeoutNow += 1500;
          return jsonResponse({
            id: 'task-json-to',
            status: 'RUNNING',
            createdAt: '2026-01-01T00:00:00Z',
          });
        },
      }
    );
    expect(jsonTimeoutCode).toBe(4);
    expect(JSON.parse(jsonTimeoutOut.toString())).toEqual({
      id: 'task-json-to',
      status: 'RUNNING',
      timedOut: true,
    });
    expect(jsonTimeoutErr.toString()).toContain('Timed out after 1s');
    expect(jsonTimeoutErr.toString()).toContain('runway tasks wait task-json-to');

    let jsonQuietNow = 1_000_000;
    const jsonQuietOut = new MemoryWritable();
    const jsonQuietErr = new MemoryWritable();
    const jsonQuietCode = await runCli(
      ['tasks', 'wait', 'task-json-q', '--timeout', '1', '--json', '--quiet'],
      {
        stdout: jsonQuietOut,
        stderr: jsonQuietErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir: createTempDir() },
        pollIntervalMs: 1,
        jitterMs: 0,
        now: () => jsonQuietNow,
        fetch: async () => {
          jsonQuietNow += 1500;
          return jsonResponse({
            id: 'task-json-q',
            status: 'RUNNING',
            createdAt: '2026-01-01T00:00:00Z',
          });
        },
      }
    );
    expect(jsonQuietCode).toBe(4);
    expect(JSON.parse(jsonQuietOut.toString())).toEqual({
      id: 'task-json-q',
      status: 'RUNNING',
      timedOut: true,
    });
    expect(jsonQuietErr.toString()).toBe('');

    // 4. Concurrent download failure aborts sibling transfer and waits for it to settle
    let siblingAborted = false;
    let siblingSettled = false;
    const outDir = createTempDir();
    const dlErr = new MemoryWritable();
    const dlCode = await runCli(['tasks', 'wait', 'task-dl-fail', '-o', `${outDir}/`, '--json'], {
      stdout: new MemoryWritable(),
      stderr: dlErr,
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      pollIntervalMs: 1,
      jitterMs: 0,
      fetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/v1/tasks/task-dl-fail')) {
          return jsonResponse({
            id: 'task-dl-fail',
            status: 'SUCCEEDED',
            createdAt: '2026-01-01T00:00:00Z',
            output: ['https://cdn.test.local/fail.mp4', 'https://cdn.test.local/slow.mp4'],
          });
        }
        if (url.includes('fail.mp4')) {
          return new Response('Forbidden', { status: 403, statusText: 'Forbidden' });
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            siblingAborted = true;
            setTimeout(() => {
              siblingSettled = true;
              reject(new Error('Aborted'));
            }, 10);
          });
        });
      },
    });
    expect(dlCode).toBe(1);
    expect(siblingAborted).toBe(true);
    expect(siblingSettled).toBe(true);
    expect(dlErr.toString()).toContain('HTTP 403');
  });

  it('shows only the saved path in the text summary once outputs are downloaded', () => {
    const task = {
      id: 'task-1',
      status: 'SUCCEEDED',
      createdAt: '2026-01-01T00:00:00Z',
      output: ['https://cdn.test.local/out.png?_jwt=signed-token'],
    } as unknown as Parameters<typeof formatTaskSummary>[0];

    const saved = formatTaskSummary(task, ['/tmp/out.png']);
    expect(saved).toContain('Saved:');
    expect(saved).toContain('/tmp/out.png');
    expect(saved).not.toContain('signed-token');
    expect(saved).not.toContain('Outputs:');

    // Without a download the URL is the only way to reach the output, so it stays
    const notSaved = formatTaskSummary(task);
    expect(notSaved).toContain('Outputs:');
    expect(notSaved).toContain('signed-token');
  });
});
