import path from 'node:path';
import { APIError, type RunwayClient } from '../client/runway.js';
import type { PathOptions } from '../config/paths.js';
import {
  type CachedCatalogPayload,
  DEFAULT_CATALOG_TTL_MS,
  getCatalogCachePath,
  mergeCatalogResponses,
  pruneCatalogEntries,
  readCatalogCache,
  STALE_VALIDATION_AGE_MS,
  writeCatalogCache,
} from './cache.js';
import {
  type CatalogEntryWithModel,
  type CatalogMedium,
  normalizeEndpointPath,
  type PublicModelCatalogResponse,
} from './types.js';

function inferMediumFromEndpoint(endpointPath: string): CatalogMedium {
  if (endpointPath.includes('mesh')) {
    return 'mesh';
  }
  if (
    endpointPath.includes('audio') ||
    endpointPath.includes('sound') ||
    endpointPath.includes('speech') ||
    endpointPath.includes('music') ||
    endpointPath.includes('voice')
  ) {
    return 'audio';
  }
  if (endpointPath.includes('image') || endpointPath.includes('vector')) {
    return 'image';
  }
  return 'video';
}

export interface CatalogProviderOptions extends PathOptions {
  ttlMs?: number;
  staleValidationAgeMs?: number;
  now?: () => number;
  debug?: (message: string) => void;
  onCacheWarning?: (message: string) => void;
}

export interface ListModelsFilter {
  medium?: CatalogMedium;
  endpoint?: string;
  includeGated?: boolean;
}

export class CatalogProvider {
  private readonly client: RunwayClient;
  private readonly cachePath: string;
  private readonly ttlMs: number;
  private readonly staleValidationAgeMs: number;
  private readonly now: () => number;
  private readonly debug?: (message: string) => void;
  private readonly onCacheWarning?: (message: string) => void;
  private memoryCache: CachedCatalogPayload | null = null;
  private readonly refreshedEntries = new Set<string>();
  private cacheWarningEmitted = false;
  private lastCacheWriteError: string | undefined;

  constructor(client: RunwayClient, opts?: CatalogProviderOptions) {
    this.client = client;
    this.cachePath = getCatalogCachePath(client.apiKey, client.baseURL, client.runwayVersion, opts);
    this.ttlMs = opts?.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.staleValidationAgeMs = opts?.staleValidationAgeMs ?? STALE_VALIDATION_AGE_MS;
    this.now = opts?.now ?? (() => Date.now());
    this.debug = opts?.debug;
    this.onCacheWarning = opts?.onCacheWarning;
  }

  getCacheFilePath(): string {
    return this.cachePath;
  }

  getLastCacheWriteError(): string | undefined {
    return this.lastCacheWriteError;
  }

  private loadCache(): CachedCatalogPayload | null {
    if (this.memoryCache) {
      return this.memoryCache;
    }
    const disk = readCatalogCache(this.cachePath);
    if (disk) {
      this.memoryCache = disk;
    }
    return disk;
  }

  private saveCache(payload: CachedCatalogPayload): void {
    const ungrouped = payload.catalog.ungroupedEntries;
    const sanitized: CachedCatalogPayload = {
      fetchedAt: payload.fetchedAt,
      etag: payload.etag,
      catalog: {
        schemaVersion: 1,
        models: payload.catalog.models,
        ...(ungrouped && ungrouped.length > 0 ? { ungroupedEntries: ungrouped } : {}),
      },
    };
    this.memoryCache = sanitized;
    const result = writeCatalogCache(this.cachePath, sanitized);
    if (!result.ok) {
      const code = (result.error as NodeJS.ErrnoException).code;
      const reason = code ?? result.error.message;
      const cacheDir = path.dirname(this.cachePath);
      const warning = `Warning: could not write model catalog cache at ${cacheDir} (${reason}). Continuing without disk cache; set RUNWAY_CACHE_DIR to a writable directory.`;
      this.lastCacheWriteError = warning;
      this.debug?.(`catalog cache write failed (${reason}, path=${this.cachePath})`);
      if (!this.cacheWarningEmitted) {
        this.cacheWarningEmitted = true;
        this.onCacheWarning?.(warning);
      }
    } else {
      this.lastCacheWriteError = undefined;
    }
  }

  getCacheAgeMs(): number | null {
    const cached = this.loadCache();
    if (!cached) {
      return null;
    }
    return Math.max(0, this.now() - cached.fetchedAt);
  }

  isStaleForValidation(modelName?: string, endpointPath?: string): boolean {
    if (modelName && endpointPath) {
      const key = `${modelName}::${normalizeEndpointPath(endpointPath)}`;
      if (this.refreshedEntries.has(key)) {
        return false;
      }
    }
    const age = this.getCacheAgeMs();
    return age !== null && age > this.staleValidationAgeMs;
  }

  async getCatalog(opts?: { forceRefresh?: boolean }): Promise<PublicModelCatalogResponse> {
    const cached = this.loadCache();
    const force = opts?.forceRefresh === true;

    if (!force && cached && this.now() - cached.fetchedAt < this.ttlMs) {
      const age = Math.max(0, this.now() - cached.fetchedAt);
      this.debug?.(`catalog cache hit (age=${age}ms, ttl=${this.ttlMs}ms, path=${this.cachePath})`);
      return cached.catalog;
    }

    this.debug?.(
      force
        ? `catalog force refresh (path=${this.cachePath})`
        : cached
          ? `catalog cache expired (age=${Math.max(0, this.now() - cached.fetchedAt)}ms, etag=${cached.etag ?? 'none'})`
          : `catalog cache miss (path=${this.cachePath})`
    );

    const headers: Record<string, string> = {};
    if (!force && cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    const result = await this.client.getWithResponse<PublicModelCatalogResponse>(
      '/v1/model_catalog',
      {
        query: {
          includeSchema: 'true',
          includePrice: 'true',
        },
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      }
    );

    if (result.status === 304 && cached) {
      this.debug?.(
        `catalog 304 Not Modified; refreshed TTL (etag=${result.etag ?? cached.etag ?? 'none'})`
      );
      const refreshed: CachedCatalogPayload = {
        fetchedAt: this.now(),
        etag: result.etag ?? cached.etag,
        catalog: cached.catalog,
      };
      this.saveCache(refreshed);
      return refreshed.catalog;
    }

    if (result.status === 200) {
      this.debug?.(
        `catalog 200 OK (${result.data.models.length} models, etag=${result.etag ?? 'none'})`
      );
      const ungrouped = result.data.ungroupedEntries;
      const updated: CachedCatalogPayload = {
        fetchedAt: this.now(),
        etag: result.etag,
        catalog: {
          schemaVersion: 1,
          models: result.data.models,
          ...(ungrouped && ungrouped.length > 0 ? { ungroupedEntries: ungrouped } : {}),
        },
      };
      this.saveCache(updated);
      return updated.catalog;
    }

    throw new Error('Unexpected 304 response without cached catalog.');
  }

  async fetchSingleModel(
    modelName: string,
    endpointPath?: string
  ): Promise<PublicModelCatalogResponse> {
    const normalizedEndpoint = endpointPath ? normalizeEndpointPath(endpointPath) : undefined;
    this.debug?.(
      `fetching single model "${modelName}"${normalizedEndpoint ? ` on ${normalizedEndpoint}` : ''}`
    );
    let response: PublicModelCatalogResponse;
    try {
      response = await this.client.get<PublicModelCatalogResponse>('/v1/model_catalog', {
        query: {
          model: modelName,
          endpoint: normalizedEndpoint,
          includeSchema: 'true',
          includePrice: 'true',
        },
      });
    } catch (err) {
      if (normalizedEndpoint && err instanceof APIError && err.status === 400) {
        this.debug?.(
          `single model fetch returned HTTP 400 for endpoint "${normalizedEndpoint}"; treating as not found`
        );
        return { schemaVersion: 1, models: [] };
      }
      throw err;
    }

    const ungrouped = response.ungroupedEntries;
    const sanitized: PublicModelCatalogResponse = {
      schemaVersion: 1,
      models: response.models,
      ...(ungrouped && ungrouped.length > 0 ? { ungroupedEntries: ungrouped } : {}),
    };

    const hasAnyEntries =
      sanitized.models.some(m => m.entries.length > 0) ||
      (sanitized.ungroupedEntries?.length ?? 0) > 0;

    for (const item of this.flattenModels(sanitized, { includeUngrouped: true })) {
      this.refreshedEntries.add(`${item.entry.requestName}::${item.entry.path}`);
    }
    if (normalizedEndpoint) {
      this.refreshedEntries.add(`${modelName}::${normalizedEndpoint}`);
    }

    const cached = this.loadCache();
    if (cached) {
      const nextCatalog = hasAnyEntries
        ? mergeCatalogResponses(cached.catalog, sanitized)
        : pruneCatalogEntries(cached.catalog, modelName, normalizedEndpoint);
      this.saveCache({
        fetchedAt: cached.fetchedAt,
        etag: cached.etag,
        catalog: nextCatalog,
      });
    }

    return sanitized;
  }

  private flattenModels(
    catalog: PublicModelCatalogResponse,
    opts?: { includeUngrouped?: boolean }
  ): CatalogEntryWithModel[] {
    const out: CatalogEntryWithModel[] = [];
    for (const model of catalog.models) {
      for (const entry of model.entries) {
        out.push({
          modelId: model.id,
          modelName: model.name,
          medium: model.medium,
          entry,
        });
      }
    }
    if (opts?.includeUngrouped && catalog.ungroupedEntries) {
      for (const entry of catalog.ungroupedEntries) {
        out.push({
          modelId: entry.requestName,
          modelName: entry.requestName,
          medium: inferMediumFromEndpoint(entry.path),
          entry,
        });
      }
    }
    return out;
  }

  async listEntries(
    filter?: ListModelsFilter & { forceRefresh?: boolean }
  ): Promise<CatalogEntryWithModel[]> {
    const catalog = await this.getCatalog({ forceRefresh: filter?.forceRefresh });
    const endpointFilter = filter?.endpoint ? normalizeEndpointPath(filter.endpoint) : undefined;

    return this.flattenModels(catalog, { includeUngrouped: false }).filter(item => {
      if (!filter?.includeGated && item.entry.state !== 'available') {
        return false;
      }
      if (filter?.medium && item.medium !== filter.medium) {
        return false;
      }
      if (endpointFilter && item.entry.path !== endpointFilter) {
        return false;
      }
      return true;
    });
  }

  async findModelEntries(
    modelName: string,
    endpointPath?: string
  ): Promise<CatalogEntryWithModel[]> {
    const normalizedEndpoint = endpointPath ? normalizeEndpointPath(endpointPath) : undefined;
    const catalog = await this.getCatalog();

    const filterMatches = (cat: PublicModelCatalogResponse): CatalogEntryWithModel[] =>
      this.flattenModels(cat, { includeUngrouped: true }).filter(item => {
        const matchesName = item.entry.requestName === modelName || item.modelId === modelName;
        if (!matchesName) {
          return false;
        }
        if (normalizedEndpoint && item.entry.path !== normalizedEndpoint) {
          return false;
        }
        return true;
      });

    const cachedMatches = filterMatches(catalog);
    if (cachedMatches.length > 0) {
      return cachedMatches;
    }

    // Model miss: try a targeted single-model fetch before declaring not found
    const fetched = await this.fetchSingleModel(modelName, normalizedEndpoint);
    return filterMatches(fetched);
  }

  async refreshModelEntry(
    modelName: string,
    endpointPath: string
  ): Promise<CatalogEntryWithModel | undefined> {
    const normalizedEndpoint = normalizeEndpointPath(endpointPath);
    const fetched = await this.fetchSingleModel(modelName, normalizedEndpoint);
    return this.flattenModels(fetched, { includeUngrouped: true }).find(
      item => item.entry.requestName === modelName && item.entry.path === normalizedEndpoint
    );
  }
}
