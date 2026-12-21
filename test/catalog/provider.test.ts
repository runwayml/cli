import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CatalogProvider } from '../../src/catalog/provider.js';
import { createRunwayClient } from '../../src/client/runway.js';
import { buildFixtureCatalog, createMockFetch, createTempDir, jsonResponse } from '../helpers.js';

describe('catalog/provider', () => {
  it('fetches catalog, caches it within TTL, hides ungroupedEntries from listEntries while allowing direct lookup, and handles 304 ETag revalidation', async () => {
    const cacheDir = createTempDir();
    let currentTime = 1_700_000_000_000;
    const catalog = buildFixtureCatalog();

    const { fetch, requests } = createMockFetch(req => {
      expect(req.path).toBe('/v1/model_catalog');
      expect(req.searchParams.get('includeSchema')).toBe('true');
      expect(req.searchParams.get('includePrice')).toBe('true');

      if (req.headers['if-none-match'] === 'W/"v1-etag"') {
        return new Response(null, {
          status: 304,
          headers: { etag: 'W/"v1-etag"' },
        });
      }
      return jsonResponse(catalog, {
        status: 200,
        headers: { etag: 'W/"v1-etag"' },
      });
    });

    const client = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      fetch,
      maxRetries: 0,
    });

    const provider = new CatalogProvider(client, {
      cacheDir,
      ttlMs: 4 * 60 * 60 * 1000,
      now: () => currentTime,
    });

    // 1. Cold miss -> HTTP 200
    const first = await provider.getCatalog();
    expect(requests).toHaveLength(1);
    expect(first.models.some(m => m.id === 'gen4.5')).toBe(true);

    // ungroupedEntries remain hidden from listEntries, but resolvable by direct lookup
    const listed = await provider.listEntries({ includeGated: true });
    expect(listed.some(item => item.entry.requestName === 'secret_codename_unreleased')).toBe(
      false
    );
    const direct = await provider.findModelEntries('secret_codename_unreleased');
    expect(direct).toHaveLength(1);
    expect(direct[0]?.entry.requestName).toBe('secret_codename_unreleased');

    // 2. Warm cache hit -> no HTTP call
    currentTime += 60_000;
    const second = await provider.getCatalog();
    expect(requests).toHaveLength(1);
    expect(second.models.length).toBe(first.models.length);

    // 3. After TTL expires -> sends If-None-Match -> receives 304 and bumps fetchedAt
    currentTime += 5 * 60 * 60 * 1000;
    const third = await provider.getCatalog();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.headers['if-none-match']).toBe('W/"v1-etag"');
    expect(third.models.length).toBe(first.models.length);

    // 4. Subsequent call immediately after 304 is a cache hit again
    currentTime += 10_000;
    await provider.getCatalog();
    expect(requests).toHaveLength(2);

    // 5. Force refresh bypasses ETag & TTL
    await provider.getCatalog({ forceRefresh: true });
    expect(requests).toHaveLength(3);
    expect(requests[2]?.headers['if-none-match']).toBeUndefined();
  });

  it('performs a targeted single-model fetch on cache miss and merges the result into cache', async () => {
    const cacheDir = createTempDir();
    const baseCatalog = buildFixtureCatalog();

    const { fetch, requests } = createMockFetch(req => {
      const model = req.searchParams.get('model');
      if (model === 'future_gen6') {
        return jsonResponse({
          schemaVersion: 1,
          models: [
            {
              id: 'future_gen6',
              name: 'Gen-6',
              medium: 'video',
              entries: [
                {
                  path: '/v1/text_to_video',
                  requestName: 'future_gen6',
                  state: 'available',
                  price: { unit: 'credits_per_second', credits: 15 },
                },
              ],
            },
          ],
          ungroupedEntries: [],
        });
      }
      return jsonResponse(baseCatalog);
    });

    const client = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      fetch,
      maxRetries: 0,
    });

    const provider = new CatalogProvider(client, { cacheDir });

    // Seed cache with initial list
    await provider.getCatalog();
    expect(requests).toHaveLength(1);

    // Look up a brand-new model not in cache -> triggers `?model=future_gen6`
    const found = await provider.findModelEntries('future_gen6');
    expect(requests).toHaveLength(2);
    expect(requests[1]?.searchParams.get('model')).toBe('future_gen6');
    expect(requests[1]?.searchParams.get('includeSchema')).toBe('true');
    expect(found).toHaveLength(1);
    expect(found[0]?.entry.requestName).toBe('future_gen6');

    // Second lookup hits the merged cache without another network call
    const cachedAgain = await provider.findModelEntries('future_gen6');
    expect(requests).toHaveLength(2);
    expect(cachedAgain).toHaveLength(1);
  });

  it('prunes stale cached entries when single-model refetch returns empty and handles 400 on bad endpoint', async () => {
    const cacheDir = createTempDir();
    const baseCatalog = buildFixtureCatalog();

    const { fetch } = createMockFetch(req => {
      const model = req.searchParams.get('model');
      const endpoint = req.searchParams.get('endpoint');
      if (endpoint === '/v1/nonexistent_endpoint') {
        return jsonResponse({ error: 'Invalid endpoint query parameter' }, { status: 400 });
      }
      if (model === 'gen4_image') {
        return jsonResponse({ schemaVersion: 1, models: [], ungroupedEntries: [] });
      }
      return jsonResponse(baseCatalog);
    });

    const client = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      fetch,
      maxRetries: 0,
    });

    const provider = new CatalogProvider(client, { cacheDir });
    await provider.getCatalog();

    // Typo in --endpoint returns empty array rather than throwing raw 400
    const badEp = await provider.findModelEntries('gen4.5', 'nonexistent-endpoint');
    expect(badEp).toEqual([]);

    // Empty refetch prunes the retired/revoked model from cache
    const refreshed = await provider.refreshModelEntry('gen4_image', '/v1/text_to_image');
    expect(refreshed).toBeUndefined();
    const afterPrune = await provider.getCatalog();
    expect(afterPrune.models.find(m => m.id === 'gen4_image')).toBeUndefined();
  });

  it('continues with in-memory cache and emits a single warning when cache directory is unwritable', async () => {
    const tempDir = createTempDir();
    const blockingFile = path.join(tempDir, 'blocked-cache');
    fs.writeFileSync(blockingFile, 'blocker', 'utf8');
    const unwritableCacheDir = path.join(blockingFile, 'runway-cli');

    const catalog = buildFixtureCatalog();
    const { fetch, requests } = createMockFetch(() => jsonResponse(catalog));
    const client = createRunwayClient({
      apiKey: 'test-key-1234',
      baseURL: 'https://api.test.local',
      fetch,
      maxRetries: 0,
    });

    const warnings: string[] = [];
    const provider = new CatalogProvider(client, {
      cacheDir: unwritableCacheDir,
      onCacheWarning: msg => warnings.push(msg),
    });

    // First call fetches and warns once without throwing
    const first = await provider.getCatalog();
    expect(first.models.length).toBe(catalog.models.length);
    expect(requests).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(unwritableCacheDir);
    expect(warnings[0]).toContain('RUNWAY_CACHE_DIR');

    // Second call uses in-memory cache (0 extra HTTP calls, still only 1 warning)
    const second = await provider.getCatalog();
    expect(second.models.length).toBe(catalog.models.length);
    expect(requests).toHaveLength(1);
    expect(warnings).toHaveLength(1);

    // Force refresh triggers another write failure, but warning is still only emitted once
    await provider.getCatalog({ forceRefresh: true });
    expect(requests).toHaveLength(2);
    expect(warnings).toHaveLength(1);
  });
});
