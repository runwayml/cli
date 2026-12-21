import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  computeCatalogCacheKey,
  getCatalogCachePath,
  mergeCatalogResponses,
  pruneCatalogEntries,
  readCatalogCache,
  writeCatalogCache,
} from '../../src/catalog/cache.js';
import { extractCatalogEndpoints } from '../../src/catalog/types.js';
import { buildFixtureCatalog, createTempDir } from '../helpers.js';

describe('catalog/cache', () => {
  it('isolates cache keys by (apiKey, baseURL, runwayVersion)', () => {
    const k1 = computeCatalogCacheKey('key-a', 'https://api.dev.runwayml.com', '2024-11-06');
    const k2 = computeCatalogCacheKey('key-b', 'https://api.dev.runwayml.com', '2024-11-06');
    const k3 = computeCatalogCacheKey('key-a', 'https://staging.example.com', '2024-11-06');
    const k4 = computeCatalogCacheKey('key-a', 'https://api.dev.runwayml.com', '2025-01-01');

    expect(k1).toHaveLength(12);
    expect(new Set([k1, k2, k3, k4]).size).toBe(4);
  });

  it('writes cache files with 0600 permissions and reads them back', () => {
    const cacheDir = createTempDir();
    const cachePath = getCatalogCachePath(
      'secret-key',
      'https://api.dev.runwayml.com',
      '2024-11-06',
      { cacheDir }
    );

    const catalog = buildFixtureCatalog();
    writeCatalogCache(cachePath, {
      fetchedAt: 1700000000000,
      etag: 'W/"abc123"',
      catalog,
    });

    const stat = fs.statSync(cachePath);
    expect(stat.mode & 0o777).toBe(0o600);

    const readBack = readCatalogCache(cachePath);
    expect(readBack).not.toBeNull();
    expect(readBack?.etag).toBe('W/"abc123"');
    expect(readBack?.fetchedAt).toBe(1700000000000);
    expect(readBack?.catalog.models.length).toBe(catalog.models.length);
  });

  it('merges partial single-model catalog responses without dropping unrelated models', () => {
    const base = buildFixtureCatalog();
    const merged = mergeCatalogResponses(base, {
      schemaVersion: 1,
      models: [
        {
          id: 'brand_new_model',
          name: 'Brand New Model',
          medium: 'image',
          entries: [
            {
              path: '/v1/text_to_image',
              requestName: 'brand_new_model',
              state: 'available',
            },
          ],
        },
        {
          id: 'gen4_image',
          name: 'Gen-4 Image Updated',
          medium: 'image',
          entries: [
            {
              path: '/v1/text_to_image',
              requestName: 'gen4_image',
              state: 'available',
              price: { unit: 'credits_per_image', credits: 4 },
            },
          ],
        },
      ],
    });

    expect(merged.models.find(m => m.id === 'brand_new_model')).toBeDefined();
    expect(merged.models.find(m => m.id === 'gen4.5')).toBeDefined();
    const updated = merged.models.find(m => m.id === 'gen4_image');
    expect(updated?.entries[0]?.price?.credits).toBe(4);
    expect(merged.ungroupedEntries).toEqual(base.ungroupedEntries);
  });

  it('prunes retired or revoked entries from cache and extracts sorted available endpoints', () => {
    const base = buildFixtureCatalog();
    const pruned = pruneCatalogEntries(base, 'gen4_image', '/v1/text_to_image');
    expect(pruned.models.find(m => m.id === 'gen4_image')).toBeUndefined();
    expect(pruned.models.find(m => m.id === 'gen4.5')).toBeDefined();

    const endpoints = extractCatalogEndpoints(base);
    expect(endpoints).toContain('/v1/text_to_video');
    expect(endpoints).toContain('/v1/text_to_image');
    expect(endpoints).toEqual([...endpoints].sort());
  });

  it('returns error without throwing when cache directory is unwritable and cleans up temp files on rename failure', () => {
    const tempDir = createTempDir();
    // A regular file where a directory is expected reliably fails mkdir across all OS/UIDs (even root)
    const blockingFile = path.join(tempDir, 'not-a-directory');
    fs.writeFileSync(blockingFile, 'blocker', 'utf8');
    const unwritableCachePath = path.join(blockingFile, 'nested', 'catalog-abc.json');

    const failResult = writeCatalogCache(unwritableCachePath, {
      fetchedAt: 1700000000000,
      catalog: buildFixtureCatalog(),
    });
    expect(failResult.ok).toBe(false);
    if (!failResult.ok) {
      expect(failResult.error).toBeInstanceOf(Error);
    }

    // Simulate rename failure after temp file is created -> temp file must be cleaned up
    const writableDir = createTempDir();
    const targetPath = path.join(writableDir, 'catalog-fail.json');
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      const err = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      throw err;
    });
    try {
      const renameFail = writeCatalogCache(targetPath, {
        fetchedAt: 1700000000000,
        catalog: buildFixtureCatalog(),
      });
      expect(renameFail.ok).toBe(false);
    } finally {
      renameSpy.mockRestore();
    }
    expect(fs.readdirSync(writableDir)).toEqual([]);
  });
});
