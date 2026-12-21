import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getCacheDir, type PathOptions } from '../config/paths.js';
import type {
  PublicCatalogEntry,
  PublicCatalogModel,
  PublicModelCatalogResponse,
} from './types.js';

export const DEFAULT_CATALOG_TTL_MS = 4 * 60 * 60 * 1000;
export const STALE_VALIDATION_AGE_MS = 60 * 1000;

export interface CachedCatalogPayload {
  fetchedAt: number;
  etag?: string;
  catalog: PublicModelCatalogResponse;
}

export function computeCatalogCacheKey(
  apiKey: string,
  baseURL: string,
  runwayVersion: string
): string {
  return crypto
    .createHash('sha256')
    .update(`${apiKey}|${baseURL.replace(/\/+$/, '')}|${runwayVersion}`)
    .digest('hex')
    .slice(0, 12);
}

export function getCatalogCachePath(
  apiKey: string,
  baseURL: string,
  runwayVersion: string,
  opts?: PathOptions
): string {
  const hash = computeCatalogCacheKey(apiKey, baseURL, runwayVersion);
  return path.join(getCacheDir(opts), `catalog-${hash}.json`);
}

export function readCatalogCache(cachePath: string): CachedCatalogPayload | null {
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const obj = parsed as Partial<CachedCatalogPayload>;
    if (
      typeof obj.fetchedAt !== 'number' ||
      !obj.catalog ||
      typeof obj.catalog !== 'object' ||
      !Array.isArray(obj.catalog.models)
    ) {
      return null;
    }
    return {
      fetchedAt: obj.fetchedAt,
      etag: typeof obj.etag === 'string' ? obj.etag : undefined,
      catalog: obj.catalog,
    };
  } catch {
    return null;
  }
}

export type WriteCatalogCacheResult = { ok: true } | { ok: false; error: Error };

export function writeCatalogCache(
  cachePath: string,
  payload: CachedCatalogPayload
): WriteCatalogCacheResult {
  const dir = path.dirname(cachePath);
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  let renamed = false;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmpPath, JSON.stringify(payload), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, cachePath);
    renamed = true;
    fs.chmodSync(cachePath, 0o600);
    return { ok: true };
  } catch (err) {
    if (!renamed) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // best-effort cleanup of temp cache file
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

/**
 * Merges a targeted catalog response (e.g. `?model=foo`) into an existing cached catalog.
 * Replaces matching `(path, requestName)` entries and appends any new models/entries.
 * Preserves `ungroupedEntries` for direct `--model` lookups while keeping them out of `models`.
 */
export function mergeCatalogResponses(
  existing: PublicModelCatalogResponse,
  partial: PublicModelCatalogResponse
): PublicModelCatalogResponse {
  const modelsById = new Map<string, PublicCatalogModel>();
  for (const model of existing.models) {
    modelsById.set(model.id, {
      ...model,
      entries: [...model.entries],
    });
  }

  for (const incomingModel of partial.models) {
    const current = modelsById.get(incomingModel.id);
    if (!current) {
      modelsById.set(incomingModel.id, {
        ...incomingModel,
        entries: [...incomingModel.entries],
      });
      continue;
    }

    const updatedEntries = [...current.entries];
    for (const incomingEntry of incomingModel.entries) {
      const idx = updatedEntries.findIndex(
        e => e.path === incomingEntry.path && e.requestName === incomingEntry.requestName
      );
      if (idx >= 0) {
        updatedEntries[idx] = incomingEntry;
      } else {
        updatedEntries.push(incomingEntry);
      }
    }

    modelsById.set(incomingModel.id, {
      ...current,
      name: incomingModel.name,
      medium: incomingModel.medium,
      entries: updatedEntries,
    });
  }

  const ungrouped: PublicCatalogEntry[] = [...(existing.ungroupedEntries ?? [])];
  for (const incomingEntry of partial.ungroupedEntries ?? []) {
    const idx = ungrouped.findIndex(
      e => e.path === incomingEntry.path && e.requestName === incomingEntry.requestName
    );
    if (idx >= 0) {
      ungrouped[idx] = incomingEntry;
    } else {
      ungrouped.push(incomingEntry);
    }
  }

  return {
    schemaVersion: 1,
    models: Array.from(modelsById.values()),
    ...(ungrouped.length > 0 ? { ungroupedEntries: ungrouped } : {}),
  };
}

/**
 * Removes entries matching `(modelName, endpointPath?)` from a cached catalog when
 * a targeted refetch returns empty (e.g. access revoked or model retired).
 */
export function pruneCatalogEntries(
  existing: PublicModelCatalogResponse,
  modelName: string,
  endpointPath?: string
): PublicModelCatalogResponse {
  const matchesTarget = (entry: PublicCatalogEntry, modelId?: string): boolean => {
    const matchesName = entry.requestName === modelName || modelId === modelName;
    if (!matchesName) {
      return false;
    }
    if (endpointPath && entry.path !== endpointPath) {
      return false;
    }
    return true;
  };

  const models: PublicCatalogModel[] = [];
  for (const model of existing.models) {
    const kept = model.entries.filter(entry => !matchesTarget(entry, model.id));
    if (kept.length > 0) {
      models.push({ ...model, entries: kept });
    }
  }

  const ungrouped = (existing.ungroupedEntries ?? []).filter(entry => !matchesTarget(entry));

  return {
    schemaVersion: 1,
    models,
    ...(ungrouped.length > 0 ? { ungroupedEntries: ungrouped } : {}),
  };
}
