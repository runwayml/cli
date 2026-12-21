import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import { detectMediaExtensionFromMagicBytes } from '../../src/client/runway.js';
import {
  buildFixtureCatalog,
  createMockFetch,
  createTempDir,
  jsonResponse,
  MemoryWritable,
  realSchemas,
} from '../helpers.js';

describe('commands/generate (end-to-end mocked HTTP)', () => {
  it('infers endpoint when model belongs to a single endpoint, and errors clearly when ambiguous or gated', async () => {
    const cacheDir = createTempDir();
    const catalog = buildFixtureCatalog();
    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir, configDir: createTempDir() },
      fetch,
    };

    // Single endpoint (`gen4_image` -> /v1/text_to_image) inferred automatically on --dry-run
    const dryOut = new MemoryWritable();
    const dryCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'a lighthouse in fog',
        '--ratio',
        '1024:1024',
        '--dry-run',
        '--json',
      ],
      { ...baseCtx, stdout: dryOut, stderr: new MemoryWritable() }
    );
    expect(dryCode).toBe(0);
    const dryJson = JSON.parse(dryOut.toString());
    expect(dryJson.endpoint).toBe('/v1/text_to_image');
    expect(dryJson.body).toEqual({
      model: 'gen4_image',
      promptText: 'a lighthouse in fog',
      ratio: '1024:1024',
    });

    // Multi-endpoint model (`gen4.5` -> text-to-video, image-to-video) asks user to specify
    const ambErr = new MemoryWritable();
    const ambCode = await runCli(
      ['generate', '--model', 'gen4.5', '--prompt-text', 'test', '--dry-run'],
      { ...baseCtx, stdout: new MemoryWritable(), stderr: ambErr }
    );
    expect(ambCode).toBe(1);
    expect(ambErr.toString()).toContain('multiple endpoints');
    expect(ambErr.toString()).toContain('text-to-video');
    expect(ambErr.toString()).toContain('image-to-video');

    // Gated model surfaces server reason
    const gatedErr = new MemoryWritable();
    const gatedCode = await runCli(['generate', '--model', 'gated_model', '--dry-run'], {
      ...baseCtx,
      stdout: new MemoryWritable(),
      stderr: gatedErr,
    });
    expect(gatedCode).toBe(1);
    expect(gatedErr.toString()).toContain('Disabled by your workspace administrator.');
  });

  it('renders dynamic model-specific --help including flags, bounds, and pricing', async () => {
    const cacheDir = createTempDir();
    const catalog = buildFixtureCatalog();
    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const out = new MemoryWritable();
    const code = await runCli(['generate', 'image-to-video', '--model', 'seedance2_5', '--help'], {
      stdout: out,
      stderr: new MemoryWritable(),
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir, configDir: createTempDir() },
      fetch,
    });

    expect(code).toBe(0);
    const help = out.toString();
    expect(help).toContain('Usage: runway generate image-to-video --model seedance2_5');
    expect(help).toContain('Price: 10 credits / sec');
    expect(help).toContain('--prompt-image');
    expect(help).toContain('--duration');
    expect(help).toContain('integer (4..30) | "auto"');
  });

  it('validates BEFORE uploading local files and skips uploads/submission on --dry-run', async () => {
    const tmp = createTempDir();
    const imgPath = path.join(tmp, 'frame.png');
    fs.writeFileSync(imgPath, Buffer.alloc(600, 1));

    const catalog = buildFixtureCatalog();
    const { fetch, requests } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({ error: 'should not be called' }, { status: 500 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch,
    };

    // Invalid duration should fail locally before touching /v1/uploads
    const errOut = new MemoryWritable();
    const badCode = await runCli(
      [
        'generate',
        'image-to-video',
        '--model',
        'seedance2_5',
        '--prompt-image',
        imgPath,
        '--duration',
        '999',
      ],
      { ...baseCtx, stdout: new MemoryWritable(), stderr: errOut }
    );
    expect(badCode).toBe(1);
    expect(errOut.toString()).toContain('--duration');
    expect(requests.some(r => r.path === '/v1/uploads')).toBe(false);

    // Valid --dry-run with local file must not upload or submit
    const dryOut = new MemoryWritable();
    const dryCode = await runCli(
      [
        'generate',
        'image-to-video',
        '--model',
        'seedance2_5',
        '--prompt-image',
        imgPath,
        '--duration',
        'auto',
        '--dry-run',
        '--json',
      ],
      { ...baseCtx, stdout: dryOut, stderr: new MemoryWritable() }
    );
    expect(dryCode).toBe(0);
    expect(requests.some(r => r.path === '/v1/uploads')).toBe(false);
    expect(requests.some(r => r.path === '/v1/image_to_video')).toBe(false);
    const dryPayload = JSON.parse(dryOut.toString());
    expect(dryPayload.localUploads).toEqual([
      { field: 'promptImage', file: imgPath, mediaType: 'image' },
    ]);
  });

  it('auto-uploads local media, sends X-Runway-Tags, polls to completion, downloads -o, and keeps stdout strictly JSON in --json mode', async () => {
    const tmp = createTempDir();
    const imgPath = path.join(tmp, 'cat.png');
    const audioPath = path.join(tmp, 'voice.mp3');
    const outFile = path.join(tmp, 'out.mp4');
    fs.writeFileSync(imgPath, Buffer.alloc(600, 1));
    fs.writeFileSync(audioPath, Buffer.alloc(600, 2));

    const catalog = buildFixtureCatalog();
    let uploadSeq = 0;
    let pollSeq = 0;

    const { fetch, requests } = createMockFetch(req => {
      if (req.method === 'GET' && req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      // SDK ephemeral upload uses POST /v1/uploads then PUT to uploadUrl
      if (req.method === 'POST' && req.path === '/v1/uploads') {
        uploadSeq++;
        const filename =
          (req.bodyJson as { filename?: string } | undefined)?.filename ?? String(uploadSeq);
        return jsonResponse({
          uploadUrl: `https://uploads.test.local/put-${uploadSeq}`,
          fields: { key: `k-${uploadSeq}` },
          runwayUri: `runway://uploaded-${filename}`,
        });
      }
      if (req.method === 'POST' && req.url.startsWith('https://uploads.test.local/')) {
        return new Response(null, { status: 204 });
      }
      if (req.method === 'POST' && req.path === '/v1/image_to_video') {
        return jsonResponse({
          id: 'task-gen-1',
          estimatedCost: { credits: 40 },
        });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-gen-1') {
        pollSeq++;
        if (pollSeq === 1) {
          return jsonResponse({
            id: 'task-gen-1',
            status: 'PENDING',
            createdAt: '2026-01-01T00:00:00Z',
            estimatedCost: { credits: 40 },
          });
        }
        if (pollSeq === 2) {
          return jsonResponse({
            id: 'task-gen-1',
            status: 'RUNNING',
            progress: 0.42,
            createdAt: '2026-01-01T00:00:00Z',
            estimatedCost: { credits: 40 },
          });
        }
        return jsonResponse({
          id: 'task-gen-1',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          cost: { credits: 40 },
          output: ['https://cdn.test.local/final.mp4'],
        });
      }
      if (req.method === 'GET' && req.url === 'https://cdn.test.local/final.mp4') {
        return new Response('rendered-video-data', { status: 200 });
      }
      return jsonResponse({ error: `unexpected ${req.method} ${req.url}` }, { status: 404 });
    });

    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();

    const code = await runCli(
      [
        'generate',
        'image-to-video',
        '--model',
        'seedance2_5',
        '--prompt-image',
        imgPath,
        '--reference-audio',
        audioPath,
        '--duration',
        'auto',
        '--no-audio',
        '--tag',
        'team:cli',
        '--tag',
        'env:test',
        '-o',
        outFile,
        '--json',
      ],
      {
        stdout,
        stderr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir: createTempDir() },
        pollIntervalMs: 1,
        jitterMs: 0,
        fetch,
      }
    );

    expect(code).toBe(0);
    // Stderr is clean in --json mode
    expect(stderr.toString()).toBe('');

    const postReq = requests.find(r => r.method === 'POST' && r.path === '/v1/image_to_video')!;
    expect(postReq).toBeDefined();
    expect(postReq.headers['x-runway-tags']).toBe('team:cli,env:test');
    expect(postReq.bodyJson).toEqual({
      model: 'seedance2_5',
      promptImage: `runway://uploaded-${path.basename(imgPath)}`,
      referenceAudio: [{ type: 'audio', uri: `runway://uploaded-${path.basename(audioPath)}` }],
      duration: 'auto',
      audio: false,
    });

    const outJson = JSON.parse(stdout.toString());
    expect(outJson.status).toBe('SUCCEEDED');
    expect(outJson.localFiles).toEqual([outFile]);
    expect(fs.readFileSync(outFile, 'utf8')).toBe('rendered-video-data');
  });

  it('auto-refreshes a single model on stale-cache validation miss (>60s) and succeeds on retry', async () => {
    const cacheDir = createTempDir();
    let currentTime = 1_700_000_000_000;
    const initialCatalog = buildFixtureCatalog();

    // Server adds a brand new ratio "4096:2160" to gen4_image when queried individually
    const updatedGen4ImageSchema = structuredClone(realSchemas['text_to_image::gen4_image']!);
    (updatedGen4ImageSchema.properties!.ratio!.enum as string[]).push('4096:2160');

    const { fetch, requests } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        if (req.searchParams.get('model') === 'gen4_image') {
          return jsonResponse({
            schemaVersion: 1,
            models: [
              {
                id: 'gen4_image',
                name: 'Gen-4 Image',
                medium: 'image',
                entries: [
                  {
                    path: '/v1/text_to_image',
                    requestName: 'gen4_image',
                    state: 'available',
                    price: { unit: 'credits_per_image', credits: 5 },
                    inputSchema: updatedGen4ImageSchema,
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse(initialCatalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir, configDir: createTempDir() },
      now: () => currentTime,
      fetch,
    };

    // 1. Seed cache at t=0
    await runCli(['models', 'list'], {
      ...baseCtx,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
    });
    expect(requests).toHaveLength(1);

    // 2. Advance clock by 2 minutes (> 60s stale-validation window, < 4h TTL)
    currentTime += 120_000;

    // 3. Pass the new ratio "4096:2160" -> stale cache fails validation -> refreshes ?model=gen4_image -> passes!
    const out = new MemoryWritable();
    const code = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'wide vista',
        '--ratio',
        '4096:2160',
        '--dry-run',
        '--json',
      ],
      { ...baseCtx, stdout: out, stderr: new MemoryWritable() }
    );

    expect(code).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.searchParams.get('model')).toBe('gen4_image');
    expect(JSON.parse(out.toString()).body.ratio).toBe('4096:2160');
  });

  it('supports --no-wait, FAILED task non-zero exit, and clean SIGINT handling', async () => {
    const cacheDir = createTempDir();
    const catalog = buildFixtureCatalog();

    let sigintHandler: (() => void) | undefined;

    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-99', estimatedCost: { credits: 5 } });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-99') {
        return jsonResponse({
          id: 'task-99',
          status: 'FAILED',
          createdAt: '2026-01-01T00:00:00Z',
          failure: 'Content moderation rejected prompt',
          failureCode: 'SAFETY.INPUT.TEXT',
          cost: { credits: 0 },
        });
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_video') {
        return jsonResponse({ id: 'task-sigint', estimatedCost: { credits: 60 } });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-sigint') {
        // Trigger SIGINT right after first poll returns RUNNING
        setTimeout(() => sigintHandler?.(), 2);
        return jsonResponse({
          id: 'task-sigint',
          status: 'RUNNING',
          progress: 0.25,
          createdAt: '2026-01-01T00:00:00Z',
          estimatedCost: { credits: 60 },
        });
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir, configDir: createTempDir() },
      pollIntervalMs: 50,
      jitterMs: 0,
      fetch,
    };

    // 1. --no-wait returns immediately with task ID
    const noWaitOut = new MemoryWritable();
    const noWaitCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'sunset',
        '--ratio',
        '1024:1024',
        '--no-wait',
        '--json',
      ],
      { ...baseCtx, stdout: noWaitOut, stderr: new MemoryWritable() }
    );
    expect(noWaitCode).toBe(0);
    expect(JSON.parse(noWaitOut.toString())).toEqual({
      id: 'task-99',
      estimatedCost: { credits: 5 },
    });

    // 2. FAILED task exits non-zero and surfaces failure + failureCode
    const failOut = new MemoryWritable();
    const failCode = await runCli(
      ['generate', '--model', 'gen4_image', '--prompt-text', 'sunset', '--ratio', '1024:1024'],
      { ...baseCtx, stdout: failOut, stderr: new MemoryWritable() }
    );
    expect(failCode).toBe(1);
    expect(failOut.toString()).toContain('SAFETY.INPUT.TEXT');
    expect(failOut.toString()).toContain('Content moderation rejected prompt');

    // 3. SIGINT prints helpful cancel/wait commands to stderr and exits 130
    const sigErr = new MemoryWritable();
    const sigCode = await runCli(
      [
        'generate',
        'text-to-video',
        '--model',
        'gen4.5',
        '--prompt-text',
        'ocean waves',
        '--ratio',
        '1280:720',
        '--duration',
        '5',
      ],
      {
        ...baseCtx,
        stdout: new MemoryWritable(),
        stderr: sigErr,
        onSigint: handler => {
          sigintHandler = handler;
          return () => {
            sigintHandler = undefined;
          };
        },
      }
    );
    expect(sigCode).toBe(130);
    expect(sigErr.toString()).toContain('runway tasks wait task-sigint');
    expect(sigErr.toString()).toContain('runway tasks cancel task-sigint');
  });

  it('refreshes stale cache on unknown flag when server launches a new parameter, and supports --input - (stdin)', async () => {
    const cacheDir = createTempDir();
    let currentTime = 1_700_000_000_000;
    const initialCatalog = buildFixtureCatalog();

    // Server adds a brand new boolean parameter `superResolution` to gen4_image
    const updatedSchema = structuredClone(realSchemas['text_to_image::gen4_image']!);
    updatedSchema.properties!.superResolution = {
      type: 'boolean',
      description: 'Enable super resolution',
    };

    const { fetch, requests } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        if (req.searchParams.get('model') === 'gen4_image') {
          return jsonResponse({
            schemaVersion: 1,
            models: [
              {
                id: 'gen4_image',
                name: 'Gen-4 Image',
                medium: 'image',
                entries: [
                  {
                    path: '/v1/text_to_image',
                    requestName: 'gen4_image',
                    state: 'available',
                    inputSchema: updatedSchema,
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse(initialCatalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir, configDir: createTempDir() },
      now: () => currentTime,
      fetch,
    };

    // Seed cache
    await runCli(['models', 'list'], {
      ...baseCtx,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
    });
    currentTime += 120_000;

    // Pass --input - (stdin) + brand-new flag `--super-resolution` with one-shot stdin
    let stdinReads = 0;
    const out = new MemoryWritable();
    const code = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--input',
        '-',
        '--super-resolution',
        '--dry-run',
        '--json',
      ],
      {
        ...baseCtx,
        stdout: out,
        stderr: new MemoryWritable(),
        readStdin: () =>
          stdinReads++ === 0
            ? JSON.stringify({ promptText: 'from stdin', ratio: '1024:1024' })
            : '',
      }
    );

    expect(code).toBe(0);
    expect(stdinReads).toBe(1);
    expect(requests).toHaveLength(2);
    expect(JSON.parse(out.toString()).body).toEqual({
      model: 'gen4_image',
      promptText: 'from stdin',
      ratio: '1024:1024',
      superResolution: true,
    });
  });

  it('fails --dry-run when a local media file does not exist and allows bypassing local Ajv validation with --no-validate', async () => {
    const cacheDir = createTempDir();
    const catalog = buildFixtureCatalog();

    const { fetch, requests } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-novalidate' });
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir, configDir: createTempDir() },
      fetch,
    };

    // 1. --dry-run rejects missing local media file instead of claiming it would be uploaded
    const missingErr = new MemoryWritable();
    const missingCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'portrait',
        '--ratio',
        '1024:1024',
        '--reference-image',
        './definitely-does-not-exist.png',
        '--dry-run',
      ],
      {
        ...baseCtx,
        stdout: new MemoryWritable(),
        stderr: missingErr,
      }
    );
    expect(missingCode).toBe(1);
    expect(missingErr.toString()).toContain('Local media file not found');

    // 2. --no-validate skips local Ajv validation and submits directly to the API
    const out = new MemoryWritable();
    const code = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'test',
        '--ratio',
        'custom-future-ratio',
        '--no-validate',
        '--no-wait',
        '--json',
      ],
      {
        ...baseCtx,
        stdout: out,
        stderr: new MemoryWritable(),
      }
    );
    expect(code).toBe(0);
    expect(JSON.parse(out.toString())).toMatchObject({ id: 'task-novalidate' });
    const post = requests.find(r => r.method === 'POST' && r.path === '/v1/text_to_image');
    expect(post?.bodyJson).toMatchObject({ ratio: 'custom-future-ratio' });
  });

  it('renders dynamic endpoints in `runway generate --help` from warm cache, silent fetch fallback, expired cache fallback, or unauthenticated hint', async () => {
    const catalog = buildFixtureCatalog();

    // 1. Unauthenticated -> exits 0 with `runway models list` hint and zero network calls
    const unauthRequests: string[] = [];
    const unauthOut = new MemoryWritable();
    const unauthErr = new MemoryWritable();
    const unauthCode = await runCli(['generate', '--help'], {
      stdout: unauthOut,
      stderr: unauthErr,
      stderrIsTTY: false,
      env: {},
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch: async input => {
        unauthRequests.push(String(input));
        return jsonResponse(catalog);
      },
    });
    expect(unauthCode).toBe(0);
    expect(unauthRequests).toHaveLength(0);
    expect(unauthErr.toString()).toBe('');
    expect(unauthOut.toString()).toContain('runway models list');

    // 2. Cold cache + authenticated -> silently fetches catalog, populates cache, prints endpoints
    const cacheDir = createTempDir();
    let currentTime = 1_700_000_000_000;
    let shouldFailFetch = false;
    const { fetch, requests } = createMockFetch(req => {
      if (shouldFailFetch) {
        throw new TypeError('offline');
      }
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const authCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir, configDir: createTempDir() },
      now: () => currentTime,
      fetch,
    };

    const coldOut = new MemoryWritable();
    const coldErr = new MemoryWritable();
    expect(
      await runCli(['generate', '--help'], { ...authCtx, stdout: coldOut, stderr: coldErr })
    ).toBe(0);
    expect(requests).toHaveLength(1);
    expect(coldErr.toString()).toBe('');
    expect(coldOut.toString()).toContain('image-to-video');
    expect(coldOut.toString()).toContain('text-to-image');

    // 3. Warm cache -> instant read from disk with zero additional network calls
    const warmOut = new MemoryWritable();
    expect(
      await runCli(['generate', '--help'], {
        ...authCtx,
        stdout: warmOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    expect(requests).toHaveLength(1);
    expect(warmOut.toString()).toContain('image-to-video');

    // 4. Expired cache + offline -> falls back to expired cached endpoints cleanly
    currentTime += 5 * 60 * 60 * 1000;
    shouldFailFetch = true;
    const staleOut = new MemoryWritable();
    const staleErr = new MemoryWritable();
    expect(
      await runCli(['generate', '--help'], { ...authCtx, stdout: staleOut, stderr: staleErr })
    ).toBe(0);
    expect(staleErr.toString()).toBe('');
    expect(staleOut.toString()).toContain('image-to-video');

    // 5. Cold cache + authenticated + offline -> exits 0 with `runway models list` fallback hint
    const offlineOut = new MemoryWritable();
    const offlineErr = new MemoryWritable();
    expect(
      await runCli(['generate', '--help'], {
        ...authCtx,
        paths: { cacheDir: createTempDir(), configDir: createTempDir() },
        stdout: offlineOut,
        stderr: offlineErr,
      })
    ).toBe(0);
    expect(offlineErr.toString()).toBe('');
    expect(offlineOut.toString()).toContain('runway models list');
  });

  it('rejects --output --dry-run, empty --input, and directory paths; refreshes stale gated models; avoids duplicate targeted fetches; and tolerates bad RUNWAY_PROFILE on --help', async () => {
    const cacheDir = createTempDir();
    const configDir = createTempDir();
    let currentTime = 1_700_000_000_000;
    const catalog = buildFixtureCatalog();

    // 1. `--output --dry-run` is rejected instead of consuming `--dry-run` as output path
    const dryOutErr = new MemoryWritable();
    const dryOutCode = await runCli(
      ['generate', '--model', 'gen4_image', '--output', '--dry-run'],
      {
        stdout: new MemoryWritable(),
        stderr: dryOutErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir, configDir },
        fetch: async () => jsonResponse(catalog),
      }
    );
    expect(dryOutCode).toBe(1);
    expect(dryOutErr.toString()).toContain('Option --output requires a value');

    // 2. Empty `--input ""` is rejected instead of ignored
    const emptyInErr = new MemoryWritable();
    const emptyInCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--input',
        '',
        '--prompt-text',
        'hi',
        '--ratio',
        '1024:1024',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: emptyInErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir, configDir },
        fetch: async () => jsonResponse(catalog),
      }
    );
    expect(emptyInCode).toBe(1);
    expect(emptyInErr.toString()).toContain('Option --input cannot be empty');

    // 3. `generate --help` succeeds even when RUNWAY_PROFILE is invalid
    const badProfOut = new MemoryWritable();
    const badProfCode = await runCli(['generate', '--help'], {
      stdout: badProfOut,
      stderr: new MemoryWritable(),
      stderrIsTTY: false,
      env: { RUNWAY_PROFILE: 'bad/profile' },
      paths: { cacheDir: createTempDir(), configDir },
      fetch: async () => jsonResponse({}),
    });
    expect(badProfCode).toBe(0);
    expect(badProfOut.toString()).toContain('Usage: runway generate');

    // 4. `--dry-run` rejects a directory passed as local media file
    const mediaDir = createTempDir();
    const dirErr = new MemoryWritable();
    const dirCode = await runCli(
      [
        'generate',
        'image-to-video',
        '--model',
        'gen4.5',
        '--prompt-image',
        mediaDir,
        '--prompt-text',
        'pan',
        '--ratio',
        '1280:720',
        '--duration',
        '5',
        '--dry-run',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: dirErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir, configDir },
        fetch: async () => jsonResponse(catalog),
      }
    );
    expect(dirCode).toBe(1);
    expect(dirErr.toString()).toContain('not a regular file');

    // 5. Stale cached gated model refreshes and succeeds once API enables it; targeted miss does not double-fetch on validation error
    const gatedCacheDir = createTempDir();
    let targetedFetches = 0;
    const { fetch: refreshFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        const model = req.searchParams.get('model');
        if (model === 'gated_model') {
          targetedFetches++;
          const baseSchema = structuredClone(realSchemas['text_to_image::gen4_image']!);
          baseSchema.properties!.model = { type: 'string', const: 'gated_model' };
          return jsonResponse({
            schemaVersion: 1,
            models: [
              {
                id: 'gated_model',
                name: 'Gated Model',
                medium: 'video',
                entries: [
                  {
                    path: '/v1/text_to_video',
                    requestName: 'gated_model',
                    state: 'available',
                    inputSchema: baseSchema,
                  },
                ],
              },
            ],
          });
        }
        if (model === 'brand_new_model') {
          targetedFetches++;
          const baseSchema = structuredClone(realSchemas['text_to_image::gen4_image']!);
          baseSchema.properties!.model = { type: 'string', const: 'brand_new_model' };
          return jsonResponse({
            schemaVersion: 1,
            models: [
              {
                id: 'brand_new_model',
                name: 'Brand New',
                medium: 'image',
                entries: [
                  {
                    path: '/v1/text_to_image',
                    requestName: 'brand_new_model',
                    state: 'available',
                    inputSchema: baseSchema,
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const staleCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: gatedCacheDir, configDir },
      now: () => currentTime,
      fetch: refreshFetch,
    };

    // Prime cache
    await runCli(['models', 'list', '--json'], {
      ...staleCtx,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
    });
    // Advance > 60s so cache is stale for validation
    currentTime += 120_000;

    // Gated model now refreshes to available and passes dry-run
    const gatedOut = new MemoryWritable();
    const gatedCode = await runCli(
      [
        'generate',
        '--model',
        'gated_model',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '--dry-run',
        '--json',
      ],
      { ...staleCtx, stdout: gatedOut, stderr: new MemoryWritable() }
    );
    expect(gatedCode).toBe(0);
    expect(targetedFetches).toBe(1);

    // Targeted miss for unknown-to-cache model fetches ONLY ONCE even when validation fails
    targetedFetches = 0;
    const missErr = new MemoryWritable();
    const missCode = await runCli(
      ['generate', '--model', 'brand_new_model', '--prompt-text', 'hello'],
      { ...staleCtx, stdout: new MemoryWritable(), stderr: missErr }
    );
    expect(missCode).toBe(1);
    expect(targetedFetches).toBe(1);

    // Empty --output "" is rejected BEFORE submitting a remote task
    let postCount = 0;
    const { fetch: noPostFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST') {
        postCount++;
        return jsonResponse({ id: 'should-not-create' });
      }
      return jsonResponse({}, { status: 404 });
    });
    const emptyOutErr = new MemoryWritable();
    const emptyOutCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '--output',
        '',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: emptyOutErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: noPostFetch,
      }
    );
    expect(emptyOutCode).toBe(1);
    expect(postCount).toBe(0);
    expect(emptyOutErr.toString()).toContain('--output path cannot be empty');

    // Empty --profile "" is rejected rather than silently falling back to env credentials
    const emptyProfErr = new MemoryWritable();
    const emptyProfCode = await runCli(
      ['generate', '--model', 'gen4_image', '--profile', '', '--dry-run'],
      {
        stdout: new MemoryWritable(),
        stderr: emptyProfErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: noPostFetch,
      }
    );
    expect(emptyProfCode).toBe(1);
    expect(emptyProfErr.toString()).toContain('--profile cannot be empty');

    // Model-specific --help documents --no-validate
    const modelHelpOut = new MemoryWritable();
    const modelHelpCode = await runCli(['generate', '--model', 'gen4_image', '--help'], {
      stdout: modelHelpOut,
      stderr: new MemoryWritable(),
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir },
      fetch: noPostFetch,
    });
    expect(modelHelpCode).toBe(0);
    expect(modelHelpOut.toString()).toContain('--no-validate');

    // --no-wait combined with --output is rejected BEFORE submitting a remote task
    const noWaitOutErr = new MemoryWritable();
    const noWaitOutCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '--no-wait',
        '--output',
        'result.png',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: noWaitOutErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: noPostFetch,
      }
    );
    expect(noWaitOutCode).toBe(1);
    expect(postCount).toBe(0);
    expect(noWaitOutErr.toString()).toContain('Cannot combine --no-wait with --output');

    // Fractional --timeout is rejected on generate CLI
    const fracGenErr = new MemoryWritable();
    const fracGenCode = await runCli(
      ['generate', '--model', 'gen4_image', '--timeout', '0.5', '--dry-run'],
      {
        stdout: new MemoryWritable(),
        stderr: fracGenErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: noPostFetch,
      }
    );
    expect(fracGenCode).toBe(1);
    expect(fracGenErr.toString()).toContain('whole number of seconds');

    // Timeout resume hint retains -o output path and explicit --profile, exits with code 4
    let timeoutNow = 1_000_000;
    const timeoutErr = new MemoryWritable();
    const { fetch: timeoutFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-resume-hint' });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-resume-hint') {
        timeoutNow += 1500;
        return jsonResponse({
          id: 'task-resume-hint',
          status: 'RUNNING',
          createdAt: '2026-01-01T00:00:00Z',
        });
      }
      return jsonResponse({}, { status: 404 });
    });
    const stagingConfigDir = createTempDir();
    fs.writeFileSync(
      path.join(stagingConfigDir, 'config.json'),
      JSON.stringify({
        version: 1,
        activeProfile: 'default',
        profiles: {
          staging: {
            apiKey: 'staging-key',
            baseURL: 'https://api.test.local',
          },
        },
      })
    );
    const timeoutCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '-o',
        'out.png',
        '--timeout',
        '1',
        '--profile',
        'staging',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: timeoutErr,
        stderrIsTTY: false,
        env: {},
        paths: { cacheDir: createTempDir(), configDir: stagingConfigDir },
        pollIntervalMs: 1,
        jitterMs: 0,
        now: () => timeoutNow,
        fetch: timeoutFetch,
      }
    );
    expect(timeoutCode).toBe(4);
    expect(timeoutErr.toString()).toContain(
      'runway tasks wait task-resume-hint -o out.png --profile staging'
    );

    // Env RUNWAY_PROFILE without explicit --profile does NOT inject --profile into resume hint
    // (preserving RUNWAYML_API_SECRET precedence on resume)
    let envProfileNow = 1_000_000;
    const envProfileErr = new MemoryWritable();
    const { fetch: envProfileFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-env-profile' });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-env-profile') {
        envProfileNow += 1500;
        return jsonResponse({
          id: 'task-env-profile',
          status: 'RUNNING',
          createdAt: '2026-01-01T00:00:00Z',
        });
      }
      return jsonResponse({}, { status: 404 });
    });
    const envProfileCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '-o',
        'out.png',
        '--timeout',
        '1',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: envProfileErr,
        stderrIsTTY: false,
        env: {
          RUNWAY_PROFILE: 'staging',
          RUNWAYML_API_SECRET: 'env-key-1234',
          RUNWAYML_BASE_URL: 'https://api.test.local',
        },
        paths: { cacheDir: createTempDir(), configDir: stagingConfigDir },
        pollIntervalMs: 1,
        jitterMs: 0,
        now: () => envProfileNow,
        fetch: envProfileFetch,
      }
    );
    expect(envProfileCode).toBe(4);
    expect(envProfileErr.toString()).toContain('runway tasks wait task-env-profile -o out.png');
    expect(envProfileErr.toString()).not.toContain('--profile staging');

    // Env RUNWAY_PROFILE WITHOUT RUNWAYML_API_SECRET DID authenticate via the staging profile,
    // so the resume hint preserves `--profile staging`
    let envSavedProfileNow = 1_000_000;
    const envSavedProfileErr = new MemoryWritable();
    const { fetch: envSavedProfileFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-env-saved-profile' });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-env-saved-profile') {
        envSavedProfileNow += 1500;
        return jsonResponse({
          id: 'task-env-saved-profile',
          status: 'RUNNING',
          createdAt: '2026-01-01T00:00:00Z',
        });
      }
      return jsonResponse({}, { status: 404 });
    });
    const envSavedProfileCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '-o',
        'out.png',
        '--timeout',
        '1',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: envSavedProfileErr,
        stderrIsTTY: false,
        env: {
          RUNWAY_PROFILE: 'staging',
          RUNWAYML_BASE_URL: 'https://api.test.local',
        },
        paths: { cacheDir: createTempDir(), configDir: stagingConfigDir },
        pollIntervalMs: 1,
        jitterMs: 0,
        now: () => envSavedProfileNow,
        fetch: envSavedProfileFetch,
      }
    );
    expect(envSavedProfileCode).toBe(4);
    expect(envSavedProfileErr.toString()).toContain(
      'runway tasks wait task-env-saved-profile -o out.png --profile staging'
    );

    // generate --json --quiet timeout emits structured JSON with task ID on stdout, quiet stderr, exit code 4
    let quietJsonNow = 1_000_000;
    const quietJsonOut = new MemoryWritable();
    const quietJsonErr = new MemoryWritable();
    const { fetch: quietJsonFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-quiet-json' });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-quiet-json') {
        quietJsonNow += 1500;
        return jsonResponse({
          id: 'task-quiet-json',
          status: 'RUNNING',
          createdAt: '2026-01-01T00:00:00Z',
        });
      }
      return jsonResponse({}, { status: 404 });
    });
    const quietJsonCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '--timeout',
        '1',
        '--json',
        '--quiet',
      ],
      {
        stdout: quietJsonOut,
        stderr: quietJsonErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        pollIntervalMs: 1,
        jitterMs: 0,
        now: () => quietJsonNow,
        fetch: quietJsonFetch,
      }
    );
    expect(quietJsonCode).toBe(4);
    expect(JSON.parse(quietJsonOut.toString())).toEqual({
      id: 'task-quiet-json',
      status: 'RUNNING',
      timedOut: true,
    });
    expect(quietJsonErr.toString()).toBe('');
  });

  it('handles stale flag parse refresh, root empty profile, pre-catalog flag checks, help refresh/empty refresh, json download/abort recovery, and extensionless uploads', async () => {
    const configDir = createTempDir();

    // 1. Stale schema FlagParseError retries once after targeted refresh (duration int -> int | "auto")
    const staleParseCacheDir = createTempDir();
    const staleCatalog = buildFixtureCatalog();
    const seedanceModel = staleCatalog.models.find(m => m.id === 'seedance2_5')!;
    const staleSeedanceSchema = structuredClone(seedanceModel.entries[0]!.inputSchema!);
    staleSeedanceSchema.properties!.duration = { type: 'integer', minimum: 4, maximum: 30 };
    seedanceModel.entries[0]!.inputSchema = staleSeedanceSchema;

    const liveCatalog = buildFixtureCatalog();
    const liveSeedanceEntry = liveCatalog.models.find(m => m.id === 'seedance2_5')!.entries[0]!;

    let parseRefreshNow = 1_000_000;
    const { fetch: staleParseFetch, requests: staleParseReqs } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog' && req.searchParams.get('model') === 'seedance2_5') {
        return jsonResponse({
          models: [
            {
              id: 'seedance2_5',
              name: 'Seedance 2.5',
              medium: 'video',
              entries: [liveSeedanceEntry],
            },
          ],
          ungroupedEntries: [],
        });
      }
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(staleCatalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const staleBaseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: staleParseCacheDir, configDir },
      now: () => parseRefreshNow,
      fetch: staleParseFetch,
    };

    // Prime cache at t = 1_000_000
    await runCli(['models', 'list'], {
      ...staleBaseCtx,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
    });
    // Advance past 60s validation staleness threshold
    parseRefreshNow += 120_000;

    const autoOut = new MemoryWritable();
    const autoCode = await runCli(
      [
        'generate',
        '--model',
        'seedance2_5',
        '--prompt-image',
        'https://example.com/start.png',
        '--duration',
        'auto',
        '--dry-run',
        '--json',
      ],
      { ...staleBaseCtx, stdout: autoOut, stderr: new MemoryWritable() }
    );
    expect(autoCode).toBe(0);
    expect(JSON.parse(autoOut.toString()).body.duration).toBe('auto');
    expect(
      staleParseReqs.some(
        r => r.path === '/v1/model_catalog' && r.searchParams.get('model') === 'seedance2_5'
      )
    ).toBe(true);

    // 2. Empty root-level `--profile ""` before `generate` is rejected with 0 HTTP calls
    const { fetch: emptyRootProfileFetch, requests: emptyRootProfileReqs } = createMockFetch(() =>
      jsonResponse(buildFixtureCatalog())
    );
    const emptyRootErr = new MemoryWritable();
    const emptyRootCode = await runCli(
      ['--profile', '', 'generate', '--model', 'gen4_image', '--dry-run'],
      {
        stdout: new MemoryWritable(),
        stderr: emptyRootErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: emptyRootProfileFetch,
      }
    );
    expect(emptyRootCode).toBe(1);
    expect(emptyRootErr.toString()).toContain('--profile cannot be empty');
    expect(emptyRootProfileReqs).toHaveLength(0);

    // 3. Incompatible `--no-wait --output` is rejected before any catalog HTTP request
    const { fetch: noWaitOutFetch, requests: noWaitOutReqs } = createMockFetch(() =>
      jsonResponse(buildFixtureCatalog())
    );
    const noWaitOutErr = new MemoryWritable();
    const noWaitOutCode = await runCli(
      ['generate', '--model', 'gen4_image', '--no-wait', '--output', 'result.png'],
      {
        stdout: new MemoryWritable(),
        stderr: noWaitOutErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: noWaitOutFetch,
      }
    );
    expect(noWaitOutCode).toBe(1);
    expect(noWaitOutErr.toString()).toContain('Cannot combine --no-wait with --output');
    expect(noWaitOutReqs).toHaveLength(0);

    // 4. Model-specific `--help` refreshes stale cached entry missing `inputSchema`
    const missingSchemaCacheDir = createTempDir();
    const partialCatalog = buildFixtureCatalog();
    const partialGen4 = partialCatalog.models.find(m => m.id === 'gen4_image')!;
    delete partialGen4.entries[0]!.inputSchema;
    const fullGen4Entry = buildFixtureCatalog().models.find(m => m.id === 'gen4_image')!
      .entries[0]!;

    let helpRefreshNow = 2_000_000;
    const { fetch: helpRefreshFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog' && req.searchParams.get('model') === 'gen4_image') {
        return jsonResponse({
          models: [
            { id: 'gen4_image', name: 'Gen-4 Image', medium: 'image', entries: [fullGen4Entry] },
          ],
          ungroupedEntries: [],
        });
      }
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(partialCatalog);
      }
      return jsonResponse({}, { status: 404 });
    });
    const helpRefreshCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: missingSchemaCacheDir, configDir },
      now: () => helpRefreshNow,
      fetch: helpRefreshFetch,
    };
    await runCli(['models', 'list'], {
      ...helpRefreshCtx,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
    });
    helpRefreshNow += 120_000;

    const helpRefreshedOut = new MemoryWritable();
    const helpRefreshedCode = await runCli(['generate', '--model', 'gen4_image', '--help'], {
      ...helpRefreshCtx,
      stdout: helpRefreshedOut,
      stderr: new MemoryWritable(),
    });
    expect(helpRefreshedCode).toBe(0);
    expect(helpRefreshedOut.toString()).toContain('--prompt-text');

    // 5. General `generate --help` does not fall back to expired cache when live refresh returns empty catalog
    const emptyRefreshCacheDir = createTempDir();
    let emptyHelpNow = 3_000_000;
    let catalogCallCount = 0;
    const { fetch: emptyHelpFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        catalogCallCount += 1;
        if (catalogCallCount === 1) {
          return jsonResponse(buildFixtureCatalog());
        }
        return jsonResponse({ models: [], ungroupedEntries: [] });
      }
      return jsonResponse({}, { status: 404 });
    });
    const emptyHelpCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: emptyRefreshCacheDir, configDir },
      now: () => emptyHelpNow,
      fetch: emptyHelpFetch,
    };
    await runCli(['models', 'list'], {
      ...emptyHelpCtx,
      stdout: new MemoryWritable(),
      stderr: new MemoryWritable(),
    });
    // Advance past 4h TTL
    emptyHelpNow += 5 * 60 * 60 * 1000;
    const emptyHelpOut = new MemoryWritable();
    const emptyHelpCode = await runCli(['generate', '--help'], {
      ...emptyHelpCtx,
      stdout: emptyHelpOut,
      stderr: new MemoryWritable(),
    });
    expect(emptyHelpCode).toBe(0);
    expect(emptyHelpOut.toString()).not.toContain('text-to-image');
    expect(emptyHelpOut.toString()).toContain('Run `runway models list`');

    // 6. `--json -o` download failure still emits succeeded task ID + downloadError JSON on stdout
    const blockingFile = path.join(createTempDir(), 'not-a-dir');
    fs.writeFileSync(blockingFile, 'regular-file');
    const badDest = path.join(blockingFile, 'out.png');
    const { fetch: dlFailFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-dl-fail' });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-dl-fail') {
        return jsonResponse({
          id: 'task-dl-fail',
          status: 'SUCCEEDED',
          createdAt: '2026-01-01T00:00:00Z',
          output: ['https://cdn.test.local/out.png'],
        });
      }
      return jsonResponse({}, { status: 404 });
    });
    const dlFailOut = new MemoryWritable();
    const dlFailErr = new MemoryWritable();
    const dlFailCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '-o',
        badDest,
        '--json',
      ],
      {
        stdout: dlFailOut,
        stderr: dlFailErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        pollIntervalMs: 1,
        jitterMs: 0,
        fetch: dlFailFetch,
      }
    );
    expect(dlFailCode).toBe(1);
    const dlFailJson = JSON.parse(dlFailOut.toString()) as {
      id: string;
      status: string;
      downloadError: string;
    };
    expect(dlFailJson.id).toBe('task-dl-fail');
    expect(dlFailJson.status).toBe('SUCCEEDED');
    expect(dlFailJson.downloadError.length).toBeGreaterThan(0);
    expect(dlFailErr.toString()).toContain('runway tasks wait task-dl-fail');

    // 7. `--json --quiet` SIGINT during polling emits `{ id, status, aborted: true }` JSON on stdout
    let abortHandler: (() => void) | undefined;
    const { fetch: quietAbortFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-quiet-abort' });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-quiet-abort') {
        setTimeout(() => abortHandler?.(), 2);
        return jsonResponse({
          id: 'task-quiet-abort',
          status: 'RUNNING',
          createdAt: '2026-01-01T00:00:00Z',
        });
      }
      return jsonResponse({}, { status: 404 });
    });
    const quietAbortOut = new MemoryWritable();
    const quietAbortErr = new MemoryWritable();
    const quietAbortCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '--json',
        '--quiet',
      ],
      {
        stdout: quietAbortOut,
        stderr: quietAbortErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        pollIntervalMs: 1,
        jitterMs: 0,
        onSigint: cb => {
          abortHandler = cb;
          return () => {
            abortHandler = undefined;
          };
        },
        fetch: quietAbortFetch,
      }
    );
    expect(quietAbortCode).toBe(130);
    expect(JSON.parse(quietAbortOut.toString())).toEqual({
      id: 'task-quiet-abort',
      status: 'RUNNING',
      aborted: true,
    });
    expect(quietAbortErr.toString()).toBe('');

    // 8. Extensionless local PNG upload detects `.png` via magic bytes; unrecognized extensionless file fails cleanly
    const mediaDir = createTempDir();
    const pngNoExt = path.join(mediaDir, 'actor-photo');
    fs.writeFileSync(
      pngNoExt,
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(600, 0),
      ])
    );
    const badNoExt = path.join(mediaDir, 'mystery-blob');
    fs.writeFileSync(badNoExt, Buffer.from('not-a-supported-media-file'));

    let uploadedFilename: string | undefined;
    const { fetch: extlessFetch, requests: extlessReqs } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST' && req.path === '/v1/uploads') {
        uploadedFilename = (req.bodyJson as { filename?: string } | undefined)?.filename;
        return jsonResponse({
          uploadUrl: 'https://upload.test.local/presigned',
          fields: { key: 'k' },
          runwayUri: 'runway://uploaded-extless-png',
        });
      }
      if (req.url === 'https://upload.test.local/presigned') {
        return new Response(null, { status: 204 });
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-extless' });
      }
      return jsonResponse({}, { status: 404 });
    });

    const pngOut = new MemoryWritable();
    const pngCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'portrait',
        '--ratio',
        '1024:1024',
        '--reference-image',
        pngNoExt,
        '--no-wait',
        '--json',
      ],
      {
        stdout: pngOut,
        stderr: new MemoryWritable(),
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: extlessFetch,
      }
    );
    expect(pngCode).toBe(0);
    expect(uploadedFilename).toBe('actor-photo.png');

    const uploadsBeforeBad = extlessReqs.filter(r => r.path === '/v1/uploads').length;
    const badErr = new MemoryWritable();
    const badCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'portrait',
        '--ratio',
        '1024:1024',
        '--reference-image',
        badNoExt,
        '--no-wait',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: badErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: extlessFetch,
      }
    );
    expect(badCode).toBe(1);
    expect(badErr.toString()).toContain('unrecognized media format');
    expect(badErr.toString()).toContain('file extension');
    expect(extlessReqs.filter(r => r.path === '/v1/uploads').length).toBe(uploadsBeforeBad);

    // 9. Extensionless raw ADTS AAC file detects `.aac` via magic bytes; invalid ADTS sampling index rejects
    const aacNoExt = path.join(mediaDir, 'voice-clip');
    // MPEG-4 ADTS header: sync 0xFFF, ID=0, layer=00, protection_absent=1 (0xF1),
    // AAC-LC + 44.1kHz (index 4) + stereo (0x50, 0x80), frameLength=600 (0x04B0 => bytes 3..5: 0x80, 0x4B, 0x1F, 0xFC)
    fs.writeFileSync(
      aacNoExt,
      Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x4b, 0x1f, 0xfc]), Buffer.alloc(600, 0)])
    );
    const badAdtsNoExt = path.join(mediaDir, 'bad-adts');
    // Invalid sampling_frequency_index = 15 (0x0F -> byte 2 = 0x7C)
    fs.writeFileSync(
      badAdtsNoExt,
      Buffer.concat([Buffer.from([0xff, 0xf1, 0x7c, 0x80, 0x4b, 0x1f, 0xfc]), Buffer.alloc(600, 0)])
    );

    uploadedFilename = undefined;
    const aacCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'portrait',
        '--ratio',
        '1024:1024',
        '--reference-image',
        aacNoExt,
        '--no-wait',
        '--json',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: new MemoryWritable(),
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: extlessFetch,
      }
    );
    expect(aacCode).toBe(0);
    expect(uploadedFilename).toBe('voice-clip.aac');

    const badAdtsErr = new MemoryWritable();
    const badAdtsCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'portrait',
        '--ratio',
        '1024:1024',
        '--reference-image',
        badAdtsNoExt,
        '--no-wait',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: badAdtsErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: extlessFetch,
      }
    );
    expect(badAdtsCode).toBe(1);
    expect(badAdtsErr.toString()).toContain('unrecognized media format');
  });

  it('infers extensionless --character type, validates extensionless files before dry-run/uploads, parses --input before catalog GET, and emits task ID JSON on polling errors', async () => {
    const configDir = createTempDir();
    const mediaDir = createTempDir();

    const pngNoExt = path.join(mediaDir, 'character-face');
    fs.writeFileSync(
      pngNoExt,
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(600, 0),
      ])
    );
    const validPng = path.join(mediaDir, 'valid.png');
    fs.writeFileSync(
      validPng,
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(600, 0),
      ])
    );
    const badNoExt = path.join(mediaDir, 'mystery-blob');
    fs.writeFileSync(badNoExt, Buffer.from('not-a-supported-media-file'));

    // 1. Act-Two `--character <extensionless-png>` infers `type: 'image'` via magic bytes
    const { fetch: catalogFetch, requests: catalogReqs } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST' && req.path === '/v1/uploads') {
        return jsonResponse({
          uploadUrl: 'https://upload.test.local/presigned',
          fields: { key: 'k' },
          runwayUri: 'runway://uploaded-file',
        });
      }
      if (req.url === 'https://upload.test.local/presigned') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({}, { status: 404 });
    });

    const charDryOut = new MemoryWritable();
    const charDryErr = new MemoryWritable();
    const charDryCode = await runCli(
      [
        'generate',
        '--model',
        'act_two',
        '--character',
        pngNoExt,
        '--reference',
        'https://example.com/ref.mp4',
        '--ratio',
        '1280:720',
        '--dry-run',
        '--json',
      ],
      {
        stdout: charDryOut,
        stderr: charDryErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: catalogFetch,
      }
    );
    expect(charDryCode).toBe(0);
    const charPayload = JSON.parse(charDryOut.toString()) as {
      body: { character: { type: string; uri: string } };
    };
    expect(charPayload.body.character.type).toBe('image');
    expect(charPayload.body.character.uri).toBe(pngNoExt);

    // 2. Unrecognized extensionless file fails fast in `--dry-run` AND before uploading valid siblings
    const badDryErr = new MemoryWritable();
    const badDryCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'portrait',
        '--ratio',
        '1024:1024',
        '--reference-image',
        badNoExt,
        '--dry-run',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: badDryErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: catalogFetch,
      }
    );
    expect(badDryCode).toBe(1);
    expect(badDryErr.toString()).toContain('unrecognized media format');

    const uploadsBeforeSibling = catalogReqs.filter(r => r.path === '/v1/uploads').length;
    const siblingErr = new MemoryWritable();
    const siblingCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'portrait',
        '--ratio',
        '1024:1024',
        '--reference-image',
        validPng,
        '--reference-image',
        badNoExt,
        '--no-wait',
      ],
      {
        stdout: new MemoryWritable(),
        stderr: siblingErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: catalogFetch,
      }
    );
    expect(siblingCode).toBe(1);
    expect(siblingErr.toString()).toContain('unrecognized media format');
    expect(catalogReqs.filter(r => r.path === '/v1/uploads').length).toBe(uploadsBeforeSibling);

    // 3. Malformed `--input` JSON fails fast before any catalog network request
    const brokenJsonPath = path.join(mediaDir, 'broken.json');
    fs.writeFileSync(brokenJsonPath, '{ not valid json');
    let networkCallsForBadInput = 0;
    const badInputErr = new MemoryWritable();
    const badInputCode = await runCli(
      ['generate', '--model', 'gen4_image', '--input', brokenJsonPath],
      {
        stdout: new MemoryWritable(),
        stderr: badInputErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        fetch: () => {
          networkCallsForBadInput++;
          return Promise.resolve(jsonResponse(buildFixtureCatalog()));
        },
      }
    );
    expect(badInputCode).toBe(1);
    expect(networkCallsForBadInput).toBe(0);
    expect(badInputErr.toString()).toContain('JSON');

    // 4. Unexpected polling error in `--json` mode still emits `{ id, error }` on stdout and recovery hints on stderr
    const { fetch: pollFailFetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(buildFixtureCatalog());
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-poll-502' });
      }
      if (req.method === 'GET' && req.path === '/v1/tasks/task-poll-502') {
        return new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' });
      }
      return jsonResponse({}, { status: 404 });
    });

    const pollFailOut = new MemoryWritable();
    const pollFailErr = new MemoryWritable();
    const pollFailCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'hello',
        '--ratio',
        '1024:1024',
        '--json',
      ],
      {
        stdout: pollFailOut,
        stderr: pollFailErr,
        stderrIsTTY: false,
        env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
        paths: { cacheDir: createTempDir(), configDir },
        pollIntervalMs: 1,
        jitterMs: 0,
        fetch: pollFailFetch,
      }
    );
    expect(pollFailCode).toBe(1);
    const pollFailJson = JSON.parse(pollFailOut.toString()) as { id: string; error: string };
    expect(pollFailJson.id).toBe('task-poll-502');
    expect(pollFailJson.error).toContain('502');
    expect(pollFailErr.toString()).toContain('Check status:   runway tasks get task-poll-502');
    expect(pollFailErr.toString()).toContain('Resume waiting: runway tasks wait task-poll-502');
    expect(pollFailErr.toString()).toContain('Cancel/delete:  runway tasks cancel task-poll-502');
    expect(pollFailErr.toString()).not.toContain('Cancel task:');

    // 5. `tasks wait missing-id --json` receiving HTTP 404 omits bogus resume/cancel hints
    const notFoundOut = new MemoryWritable();
    const notFoundErr = new MemoryWritable();
    const notFoundCode = await runCli(['tasks', 'wait', 'missing-id', '--json'], {
      stdout: notFoundOut,
      stderr: notFoundErr,
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir },
      fetch: async () => jsonResponse({ error: 'Task not found' }, { status: 404 }),
    });
    expect(notFoundCode).toBe(1);
    const notFoundJson = JSON.parse(notFoundOut.toString()) as { id: string; error: string };
    expect(notFoundJson.id).toBe('missing-id');
    expect(notFoundJson.error).toContain('Task not found');
    expect(notFoundErr.toString()).not.toContain('Resume waiting:');
    expect(notFoundErr.toString()).not.toContain('Cancel/delete:');

    // 6. ID3v2-tagged extensionless audio distinguishes ADTS AAC (.aac) from MP3 (.mp3)
    const id3TagBody = Buffer.alloc(16, 0x00);
    const id3Header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]);
    const id3AacFile = path.join(mediaDir, 'tagged-voice');
    fs.writeFileSync(
      id3AacFile,
      Buffer.concat([
        id3Header,
        id3TagBody,
        Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x4b, 0x1f, 0xfc]),
        Buffer.alloc(600, 0),
      ])
    );
    const id3Mp3File = path.join(mediaDir, 'tagged-song');
    fs.writeFileSync(
      id3Mp3File,
      Buffer.concat([
        id3Header,
        id3TagBody,
        Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00]),
        Buffer.alloc(600, 0),
      ])
    );
    expect(detectMediaExtensionFromMagicBytes(id3AacFile)).toBe('.aac');
    expect(detectMediaExtensionFromMagicBytes(id3Mp3File)).toBe('.mp3');
  });

  it('points to --model when a model name is given in the endpoint position', async () => {
    const catalog = buildFixtureCatalog();
    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });
    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch,
    };

    const slipErr = new MemoryWritable();
    const slipCode = await runCli(['generate', 'gen4_image', '--prompt-text', 'x'], {
      ...baseCtx,
      stdout: new MemoryWritable(),
      stderr: slipErr,
    });
    expect(slipCode).toBe(1);
    expect(slipErr.toString()).toContain('"gen4_image" is a model, not an endpoint');
    expect(slipErr.toString()).toContain('runway generate --model gen4_image');

    const helpOut = new MemoryWritable();
    const helpErr = new MemoryWritable();
    const helpCode = await runCli(['generate', 'gen4_image', '--help'], {
      ...baseCtx,
      stdout: helpOut,
      stderr: helpErr,
    });
    expect(helpCode).toBe(0);
    expect(helpOut.toString()).toContain('Available endpoints:');
    expect(helpErr.toString()).toContain('runway generate --model gen4_image --help');

    // A real endpoint with no --model keeps the plain message
    const endpointErr = new MemoryWritable();
    const endpointCode = await runCli(['generate', 'text-to-image', '--prompt-text', 'x'], {
      ...baseCtx,
      stdout: new MemoryWritable(),
      stderr: endpointErr,
    });
    expect(endpointCode).toBe(1);
    expect(endpointErr.toString()).toContain('Missing required option --model <name>');
    expect(endpointErr.toString()).not.toContain('is a model');
  });

  it('prints follow-up commands on stderr after --no-wait, and stays silent with --quiet', async () => {
    const catalog = buildFixtureCatalog();
    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      if (req.method === 'POST' && req.path === '/v1/text_to_image') {
        return jsonResponse({ id: 'task-nw', estimatedCost: { credits: 5 } });
      }
      return jsonResponse({}, { status: 404 });
    });
    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch,
    };
    const args = [
      'generate',
      '--model',
      'gen4_image',
      '--prompt-text',
      'x',
      '--ratio',
      '1024:1024',
      '--no-wait',
      '--json',
    ];

    const out = new MemoryWritable();
    const err = new MemoryWritable();
    expect(await runCli(args, { ...baseCtx, stdout: out, stderr: err })).toBe(0);
    // stdout stays pure JSON; the hint goes to stderr
    expect(JSON.parse(out.toString()).id).toBe('task-nw');
    expect(err.toString()).toContain('runway tasks wait task-nw');
    expect(err.toString()).toContain('runway tasks get task-nw');

    const quietErr = new MemoryWritable();
    expect(
      await runCli([...args, '--quiet'], {
        ...baseCtx,
        stdout: new MemoryWritable(),
        stderr: quietErr,
      })
    ).toBe(0);
    expect(quietErr.toString()).not.toContain('runway tasks');
  });

  it('handles --format collision on models defining format, invalid tag=path, missing --input, and <512-byte upload preflight (DEV-507..511)', async () => {
    const tmp = createTempDir();
    const validPng = path.join(tmp, 'huts.png');
    fs.writeFileSync(
      validPng,
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(600, 0),
      ])
    );
    const tinyPng = path.join(tmp, 'tiny.png');
    fs.writeFileSync(tinyPng, Buffer.from('tiny'));

    const catalog = buildFixtureCatalog();
    catalog.models.push({
      id: 'mirelo-sfx-2-0',
      name: 'Mirelo SFX 2.0',
      medium: 'audio',
      entries: [
        {
          path: '/v1/sound_effect',
          requestName: 'mirelo_sfx_2_0',
          state: 'available',
          price: { unit: 'credits_per_second', credits: 2 },
          inputSchema: {
            type: 'object',
            required: ['promptText'],
            additionalProperties: false,
            properties: {
              model: { type: 'string', const: 'mirelo_sfx_2_0' },
              promptText: { type: 'string', description: 'Sound effect prompt' },
              duration: { type: 'number', minimum: 1, maximum: 10 },
              format: {
                type: 'string',
                enum: ['mp3', 'wav', 'flac'],
                default: 'mp3',
                description: 'Audio output format',
              },
            },
          },
        },
      ],
    });

    const { fetch, requests } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({ error: 'unexpected call' }, { status: 500 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch,
    };

    // DEV-508: `--format wav` routes to model's `format` field on mirelo_sfx_2_0
    const sfxOut = new MemoryWritable();
    const sfxErr = new MemoryWritable();
    const sfxCode = await runCli(
      [
        'generate',
        'sound-effect',
        '--model',
        'mirelo_sfx_2_0',
        '--prompt-text',
        'typewriter',
        '--format',
        'wav',
        '--dry-run',
        '--json',
      ],
      { ...baseCtx, stdout: sfxOut, stderr: sfxErr }
    );
    expect(sfxCode, sfxErr.toString()).toBe(0);
    expect(JSON.parse(sfxOut.toString()).body.format).toBe('wav');

    // DEV-508: global `--format json` BEFORE `generate` sets CLI format AND `--format flac` sets model field
    const preFormatOut = new MemoryWritable();
    const preFormatCode = await runCli(
      [
        '--format',
        'json',
        'generate',
        'sound-effect',
        '--model',
        'mirelo_sfx_2_0',
        '--prompt-text',
        'rain',
        '--format=flac',
        '--dry-run',
      ],
      { ...baseCtx, stdoutIsTTY: true, stdout: preFormatOut, stderr: new MemoryWritable() }
    );
    expect(preFormatCode).toBe(0);
    expect(JSON.parse(preFormatOut.toString()).body.format).toBe('flac');

    // DEV-508: `--format json` AFTER `generate` on mirelo_sfx_2_0 fails model validation with hint
    const sfxJsonErr = new MemoryWritable();
    const sfxJsonCode = await runCli(
      [
        'generate',
        'sound-effect',
        '--model',
        'mirelo_sfx_2_0',
        '--prompt-text',
        'rain',
        '--format',
        'json',
        '--dry-run',
      ],
      { ...baseCtx, stdout: new MemoryWritable(), stderr: sfxJsonErr }
    );
    expect(sfxJsonCode).toBe(1);
    expect(sfxJsonErr.toString()).toContain('use --json or pass --format before "generate"');

    // DEV-508: models WITHOUT a `format` property still use `--format json` as CLI output format
    const otherModelOut = new MemoryWritable();
    const otherModelCode = await runCli(
      [
        'generate',
        'text-to-video',
        '--model',
        'gen4.5',
        '--prompt-text',
        'sunset',
        '--ratio',
        '1280:720',
        '--duration',
        '5',
        '--format',
        'json',
        '--dry-run',
      ],
      { ...baseCtx, stdoutIsTTY: true, stdout: otherModelOut, stderr: new MemoryWritable() }
    );
    expect(otherModelCode).toBe(0);
    expect(JSON.parse(otherModelOut.toString()).body.promptText).toBe('sunset');

    // DEV-508: invalid `--format wav` on model without `format` property still errors as CLI format
    const badCliFormatErr = new MemoryWritable();
    const badCliFormatCode = await runCli(
      [
        'generate',
        'text-to-video',
        '--model',
        'gen4.5',
        '--prompt-text',
        'sunset',
        '--ratio',
        '1280:720',
        '--duration',
        '5',
        '--format',
        'wav',
        '--dry-run',
      ],
      { ...baseCtx, stdout: new MemoryWritable(), stderr: badCliFormatErr }
    );
    expect(badCliFormatCode).toBe(1);
    expect(badCliFormatErr.toString()).toContain('Invalid --format value "wav"');

    // DEV-509: `1hut=<file>` flows into plain-English tag validation instead of "Local media file not found"
    const tagErr = new MemoryWritable();
    const tagCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'wooden huts',
        '--ratio',
        '1024:1024',
        '--reference-images',
        `1hut=${validPng}`,
        '--dry-run',
      ],
      { ...baseCtx, stdout: new MemoryWritable(), stderr: tagErr }
    );
    expect(tagCode).toBe(1);
    expect(tagErr.toString()).toContain('"1hut"');
    expect(tagErr.toString()).toContain('must start with a lowercase letter');
    expect(tagErr.toString()).not.toContain('Local media file not found');
    expect(tagErr.toString()).not.toContain('^[a-z');

    // DEV-510: missing `--input` file shows clean error without raw Node ENOENT message
    const missingInputErr = new MemoryWritable();
    const missingPath = path.join(tmp, 'missing-input.json');
    const missingInputCode = await runCli(
      ['generate', '--model', 'gen4.5', '--input', missingPath, '--dry-run'],
      { ...baseCtx, stdout: new MemoryWritable(), stderr: missingInputErr }
    );
    expect(missingInputCode).toBe(1);
    expect(missingInputErr.toString()).toContain(`Input file not found: ${missingPath}`);
    expect(missingInputErr.toString()).not.toContain('ENOENT');

    // DEV-511: < 512-byte local media file fails pre-flight in --dry-run and before any /v1/uploads call
    const tinyDryErr = new MemoryWritable();
    const tinyDryCode = await runCli(
      [
        'generate',
        '--model',
        'gen4_image',
        '--prompt-text',
        'tiny',
        '--ratio',
        '1024:1024',
        '--reference-image',
        tinyPng,
        '--dry-run',
      ],
      { ...baseCtx, stdout: new MemoryWritable(), stderr: tinyDryErr }
    );
    expect(tinyDryCode).toBe(1);
    expect(tinyDryErr.toString()).toContain('tiny.png');
    expect(tinyDryErr.toString()).toContain('4 bytes');
    expect(tinyDryErr.toString()).toContain('512 bytes');
    expect(requests.some(r => r.path === '/v1/uploads')).toBe(false);
  });

  it('supports discriminated object unions end-to-end on TTS (--help, bare shorthand, dot-path, JSON, validation, conflicts) (DEV-506)', async () => {
    const catalog = buildFixtureCatalog();
    catalog.models.push({
      id: 'eleven-multilingual-v2',
      name: 'Eleven Multilingual v2',
      medium: 'audio',
      entries: [
        {
          path: '/v1/text_to_speech',
          requestName: 'eleven_multilingual_v2',
          state: 'available',
          price: { unit: 'credits_per_input_character', credits: 1 },
          inputSchema: {
            type: 'object',
            required: ['model', 'promptText', 'voice'],
            additionalProperties: false,
            properties: {
              model: { type: 'string', const: 'eleven_multilingual_v2' },
              promptText: { type: 'string', description: 'Text to synthesize' },
              voice: {
                description: 'The voice to use for the generated speech.',
                oneOf: [
                  {
                    type: 'object',
                    required: ['type', 'presetId'],
                    additionalProperties: false,
                    properties: {
                      type: { type: 'string', const: 'runway-preset' },
                      presetId: {
                        type: 'string',
                        enum: ['Maya', 'Arjun', 'Serene', 'Bernard'],
                      },
                    },
                  },
                  {
                    type: 'object',
                    required: ['type', 'id'],
                    additionalProperties: false,
                    properties: {
                      type: { type: 'string', const: 'custom' },
                      id: { type: 'string' },
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    });

    const { fetch } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog);
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir: createTempDir(), configDir: createTempDir() },
      fetch,
    };

    // 1. `--help` displays variant shapes, dot-path flags, and concrete examples
    const helpOut = new MemoryWritable();
    expect(
      await runCli(['generate', 'text-to-speech', '--model', 'eleven_multilingual_v2', '--help'], {
        ...baseCtx,
        stdout: helpOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    const helpText = helpOut.toString();
    expect(helpText).toContain('--voice.preset-id');
    expect(helpText).toContain('--voice.id');
    expect(helpText).toContain('--voice Maya');

    // 2. Bare preset shorthand `--voice Maya`
    const bareOut = new MemoryWritable();
    expect(
      await runCli(
        [
          'generate',
          'text-to-speech',
          '--model',
          'eleven_multilingual_v2',
          '--prompt-text',
          'Hello world',
          '--voice',
          'Maya',
          '--dry-run',
          '--json',
        ],
        { ...baseCtx, stdout: bareOut, stderr: new MemoryWritable() }
      )
    ).toBe(0);
    expect(JSON.parse(bareOut.toString()).body.voice).toEqual({
      type: 'runway-preset',
      presetId: 'Maya',
    });

    // 3. Dot-path flag `--voice.preset-id Bernard` infers `type: "runway-preset"`
    const dotOut = new MemoryWritable();
    expect(
      await runCli(
        [
          'generate',
          'text-to-speech',
          '--model',
          'eleven_multilingual_v2',
          '--prompt-text',
          'Hello world',
          '--voice.preset-id',
          'Bernard',
          '--dry-run',
          '--json',
        ],
        { ...baseCtx, stdout: dotOut, stderr: new MemoryWritable() }
      )
    ).toBe(0);
    expect(JSON.parse(dotOut.toString()).body.voice).toEqual({
      type: 'runway-preset',
      presetId: 'Bernard',
    });

    // 4. Invalid preset in JSON suggests the real registered `--voice.preset-id` flag
    const badJsonErr = new MemoryWritable();
    expect(
      await runCli(
        [
          'generate',
          'text-to-speech',
          '--model',
          'eleven_multilingual_v2',
          '--prompt-text',
          'Hello world',
          '--voice',
          '{"type":"runway-preset","presetId":"Rumbleton"}',
          '--dry-run',
        ],
        { ...baseCtx, stdout: new MemoryWritable(), stderr: badJsonErr }
      )
    ).toBe(1);
    expect(badJsonErr.toString()).toContain('Invalid value for --voice.preset-id');

    // 5. Conflicting variant dot-path flags fail clearly
    const conflictErr = new MemoryWritable();
    expect(
      await runCli(
        [
          'generate',
          'text-to-speech',
          '--model',
          'eleven_multilingual_v2',
          '--prompt-text',
          'Hello world',
          '--voice.preset-id',
          'Maya',
          '--voice.id',
          'custom_123',
          '--dry-run',
        ],
        { ...baseCtx, stdout: new MemoryWritable(), stderr: conflictErr }
      )
    ).toBe(1);
    expect(conflictErr.toString()).toContain('Conflicting options for --voice');
  });
});
