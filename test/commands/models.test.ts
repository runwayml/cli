import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import {
  buildFixtureCatalog,
  createMockFetch,
  createTempDir,
  jsonResponse,
  MemoryWritable,
} from '../helpers.js';

describe('commands/models', () => {
  it('lists models with filters, excludes ungroupedEntries, and hides gated models unless --all', async () => {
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

    // List all available models (JSON)
    const out1 = new MemoryWritable();
    const code1 = await runCli(['models', 'list', '--json'], {
      ...baseCtx,
      stdout: out1,
      stderr: new MemoryWritable(),
    });
    expect(code1).toBe(0);
    const items = JSON.parse(out1.toString()) as Array<{
      model: string;
      state: string;
      medium: string;
      endpoint: string;
    }>;
    expect(items.some(i => i.model === 'secret_codename_unreleased')).toBe(false);
    expect(items.some(i => i.model === 'gated_model')).toBe(false);
    expect(items.some(i => i.model === 'gen4.5' && i.endpoint === 'text-to-video')).toBe(true);

    // Filter by medium + endpoint
    const out2 = new MemoryWritable();
    await runCli(['models', 'list', '--medium', 'image', '--endpoint', 'text-to-image', '--json'], {
      ...baseCtx,
      stdout: out2,
      stderr: new MemoryWritable(),
    });
    const imgItems = JSON.parse(out2.toString()) as Array<{ model: string }>;
    expect(imgItems.map(i => i.model)).toEqual(['gen4_image']);

    // Include gated with --all
    const out3 = new MemoryWritable();
    await runCli(['models', 'list', '--all', '--json'], {
      ...baseCtx,
      stdout: out3,
      stderr: new MemoryWritable(),
    });
    const allItems = JSON.parse(out3.toString()) as Array<{ model: string; state: string }>;
    expect(allItems.some(i => i.model === 'gated_model' && i.state === 'gated')).toBe(true);
  });

  it('describes a model with pricing and flags, and refreshes catalog cache', async () => {
    const cacheDir = createTempDir();
    const catalog = buildFixtureCatalog();
    const { fetch, requests } = createMockFetch(req => {
      if (req.path === '/v1/model_catalog') {
        return jsonResponse(catalog, { headers: { etag: 'W/"etag-1"' } });
      }
      return jsonResponse({}, { status: 404 });
    });

    const baseCtx = {
      stderrIsTTY: false,
      env: { RUNWAYML_API_SECRET: 'test-key-1234', RUNWAYML_BASE_URL: 'https://api.test.local' },
      paths: { cacheDir, configDir: createTempDir() },
      fetch,
    };

    const descOut = new MemoryWritable();
    const code = await runCli(['models', 'describe', 'seedance2_5'], {
      ...baseCtx,
      stdoutIsTTY: true,
      stdout: descOut,
      stderr: new MemoryWritable(),
    });
    expect(code).toBe(0);
    const text = descOut.toString();
    expect(text).toContain('Seedance 2.5 (seedance2_5)');
    expect(text).toContain('Price:    10 credits / sec');
    expect(text).toContain('--duration');
    expect(text).toContain('integer (4..30) | "auto"');

    // Nested object dot-path flags (e.g. klingO3_4k providerSettings) are listed
    const klingOut = new MemoryWritable();
    const klingCode = await runCli(['models', 'describe', 'klingO3_4k'], {
      ...baseCtx,
      stdoutIsTTY: true,
      stdout: klingOut,
      stderr: new MemoryWritable(),
    });
    expect(klingCode).toBe(0);
    const klingText = klingOut.toString();
    expect(klingText).toContain('--provider-settings.multi-prompt');
    expect(klingText).toContain('--provider-settings.shot-type');
    expect(klingText).toContain('intelligence | customize');

    // Force refresh triggers a second fetch without If-None-Match
    const refOut = new MemoryWritable();
    const refCode = await runCli(['models', 'refresh', '--json'], {
      ...baseCtx,
      stdout: refOut,
      stderr: new MemoryWritable(),
    });
    expect(refCode).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.headers['if-none-match']).toBeUndefined();
    expect(JSON.parse(refOut.toString()).refreshed).toBe(true);
  });

  it('lists models alphabetically by model then endpoint, whatever order the catalog returns', async () => {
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

    const jsonOut = new MemoryWritable();
    const jsonCode = await runCli(['models', 'list', '--json'], {
      ...baseCtx,
      stdout: jsonOut,
      stderr: new MemoryWritable(),
    });
    expect(jsonCode).toBe(0);
    const keys = (JSON.parse(jsonOut.toString()) as Array<{ model: string; path: string }>).map(
      item => `${item.model} ${item.path}`.toLowerCase()
    );
    expect(keys.length).toBeGreaterThan(2);
    expect(keys).toEqual([...keys].sort());
    // The fixture catalog starts with gen4_image, so an unsorted list would not start here
    expect(keys[0]).toContain('act_two');

    const textOut = new MemoryWritable();
    const textCode = await runCli(['models', 'list', '--format', 'text'], {
      ...baseCtx,
      stdout: textOut,
      stderr: new MemoryWritable(),
    });
    expect(textCode).toBe(0);
    const text = textOut.toString();
    expect(text.indexOf('act_two')).toBeLessThan(text.indexOf('gen4_image'));
    expect(text.indexOf('gen4_image')).toBeLessThan(text.indexOf('wan3'));
  });

  it('succeeds with a single stderr warning when cache directory is unwritable, respects --quiet, and keeps --json stdout valid', async () => {
    const tempDir = createTempDir();
    const blockingFile = path.join(tempDir, 'blocked');
    fs.writeFileSync(blockingFile, 'blocker', 'utf8');
    const unwritableCacheDir = path.join(blockingFile, 'runway-cli');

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
      paths: { cacheDir: unwritableCacheDir, configDir: createTempDir() },
      fetch,
    };

    // 1. Text mode: succeeds, prints models on stdout, emits one warning with path & RUNWAY_CACHE_DIR on stderr
    const textOut = new MemoryWritable();
    const textErr = new MemoryWritable();
    expect(
      await runCli(['models', 'list'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: textOut,
        stderr: textErr,
      })
    ).toBe(0);
    expect(textOut.toString()).toContain('gen4_image');
    const warnLines = textErr
      .toString()
      .split('\n')
      .filter(line => line.includes('RUNWAY_CACHE_DIR'));
    expect(warnLines).toHaveLength(1);
    expect(warnLines[0]).toContain(unwritableCacheDir);

    // 2. --quiet mode: succeeds and suppresses stderr warning
    const quietOut = new MemoryWritable();
    const quietErr = new MemoryWritable();
    expect(
      await runCli(['models', 'list', '--quiet'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: quietOut,
        stderr: quietErr,
      })
    ).toBe(0);
    expect(quietOut.toString()).toContain('gen4_image');
    expect(quietErr.toString()).toBe('');

    // 3. --json mode: succeeds and stdout remains strictly parseable JSON
    const jsonOut = new MemoryWritable();
    const jsonErr = new MemoryWritable();
    expect(
      await runCli(['models', 'list', '--json'], {
        ...baseCtx,
        stdoutIsTTY: false,
        stdout: jsonOut,
        stderr: jsonErr,
      })
    ).toBe(0);
    const items = JSON.parse(jsonOut.toString()) as Array<{ model: string }>;
    expect(items.some(item => item.model === 'gen4_image')).toBe(true);
    expect(jsonErr.toString()).toBe('');

    // 4. models refresh reports cached: false in JSON when cache write fails
    const refreshOut = new MemoryWritable();
    expect(
      await runCli(['models', 'refresh', '--json'], {
        ...baseCtx,
        stdoutIsTTY: false,
        stdout: refreshOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    const refreshJson = JSON.parse(refreshOut.toString());
    expect(refreshJson.refreshed).toBe(true);
    expect(refreshJson.cached).toBe(false);
    expect(refreshJson.cacheWarning).toContain('RUNWAY_CACHE_DIR');
  });

  it('renders formatted rates, defaultCredits, minimumCredits, and rounded floats in text output while preserving raw --json (DEV-505)', async () => {
    const catalog = buildFixtureCatalog();
    catalog.models.push(
      {
        id: 'veo3-1-fast',
        name: 'Veo 3.1 Fast',
        medium: 'video',
        entries: [
          {
            path: '/v1/text_to_video',
            requestName: 'veo3.1_fast',
            state: 'available',
            price: {
              unit: 'credits_per_second',
              credits: 10,
              rates: [
                { credits: 10, audio: false },
                { credits: 15, audio: true },
              ],
            },
          },
        ],
      },
      {
        id: 'tripo3d-h3-1',
        name: 'Tripo3D H3.1',
        medium: 'mesh',
        entries: [
          {
            path: '/v1/text_to_mesh',
            requestName: 'tripo3d_h3_1',
            state: 'available',
            price: { unit: 'credits_per_mesh', credits: 10, defaultCredits: 20 },
          },
        ],
      },
      {
        id: 'eleven-music-v2-5',
        name: 'Eleven Music v2.5',
        medium: 'audio',
        entries: [
          {
            path: '/v1/text_to_music',
            requestName: 'eleven_music_v2_5',
            state: 'available',
            price: {
              unit: 'credits_per_output_second',
              credits: 0.32666666666666666,
              minimumCredits: 1,
              defaultCredits: 10,
            },
          },
        ],
      },
      {
        id: 'eleven-text-to-sound-v2',
        name: 'ElevenLabs SFX v2',
        medium: 'audio',
        entries: [
          {
            path: '/v1/sound_effect',
            requestName: 'eleven_text_to_sound_v2',
            state: 'available',
            price: {
              unit: 'credits_per_output_second',
              credits: 1,
              minimumCredits: 1,
              defaultCredits: 30,
            },
          },
        ],
      }
    );
    const actTwo = catalog.models.find(m => m.name === 'Act-Two');
    if (actTwo?.entries[0]?.price) {
      actTwo.entries[0].price.minimumCredits = 15;
    }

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

    const listTextOut = new MemoryWritable();
    expect(
      await runCli(['models', 'list'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: listTextOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    const listText = listTextOut.toString();
    expect(listText).toContain('10-15 cr/s');
    expect(listText).toContain('20 cr/mesh (base 10)');
    expect(listText).toContain('5 cr/s (min 15)');
    expect(listText).toContain('0.33 cr/out-s (min 1)');
    expect(listText).toContain('1 cr/out-s (min 1)');
    expect(listText).not.toContain('10 cr/out-s');
    expect(listText).not.toContain('30 cr/out-s');
    expect(listText).not.toContain('0.32666666666666666');

    const descOut = new MemoryWritable();
    expect(
      await runCli(['models', 'describe', 'veo3.1_fast'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: descOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    expect(descOut.toString()).toContain(
      'Price:    10 credits / sec (no audio), 15 credits / sec (audio)'
    );

    const sfxDescOut = new MemoryWritable();
    expect(
      await runCli(['models', 'describe', 'eleven_text_to_sound_v2'], {
        ...baseCtx,
        stdoutIsTTY: true,
        stdout: sfxDescOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    expect(sfxDescOut.toString()).toContain(
      'Price:    1 credits / output sec (min 1 credits, default run 30 credits)'
    );

    const jsonOut = new MemoryWritable();
    expect(
      await runCli(['models', 'list', '--json'], {
        ...baseCtx,
        stdoutIsTTY: false,
        stdout: jsonOut,
        stderr: new MemoryWritable(),
      })
    ).toBe(0);
    const jsonItems = JSON.parse(jsonOut.toString()) as Array<{
      model: string;
      price?: { credits: number; rates?: unknown[]; defaultCredits?: number };
    }>;
    const music = jsonItems.find(i => i.model === 'eleven_music_v2_5');
    expect(music?.price?.credits).toBe(0.32666666666666666);
    const veo = jsonItems.find(i => i.model === 'veo3.1_fast');
    expect(veo?.price?.rates).toHaveLength(2);
  });
});
