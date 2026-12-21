import type { Command } from 'commander';
import {
  type CatalogEntryWithModel,
  type CatalogMedium,
  endpointPathToSlug,
} from '../catalog/types.js';
import { type CliContext, CliExitError, isJsonMode } from '../context.js';
import {
  createSpinner,
  formatPrice,
  formatTable,
  writeJson,
  writeStdout,
} from '../output/format.js';
import {
  buildFlagsFromFields,
  formatFieldTypeSummary,
  formatPriceLine,
} from '../schema/flagBuilder.js';
import { introspectSchema } from '../schema/introspect.js';
import { addSharedOptions, createCatalogProviderForContext } from './common.js';

const VALID_MEDIA = new Set<CatalogMedium>(['video', 'image', 'audio', 'mesh']);

function compareText(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left < right ? -1 : left > right ? 1 : 0;
}

// Alphabetical by model, then endpoint, so the order does not depend on the catalog response
function compareListEntries(a: CatalogEntryWithModel, b: CatalogEntryWithModel): number {
  return (
    compareText(a.entry.requestName, b.entry.requestName) || compareText(a.entry.path, b.entry.path)
  );
}

export function registerModelsCommands(program: Command, ctx: CliContext): void {
  const models = program
    .command('models')
    .description('Discover available Runway models and their schemas');

  addSharedOptions(
    models
      .command('list')
      .description('List available models from the Runway model catalog')
      .option('--medium <medium>', 'Filter by medium (video|image|audio|mesh)')
      .option(
        '--endpoint <endpoint>',
        'Filter by endpoint (e.g. text-to-video or /v1/text_to_video)'
      )
      .option('--all', 'Include gated models as well as available models')
  ).action(async (opts: { medium?: string; endpoint?: string; all?: boolean }) => {
    let medium: CatalogMedium | undefined;
    if (opts.medium) {
      const normalized = opts.medium.toLowerCase() as CatalogMedium;
      if (!VALID_MEDIA.has(normalized)) {
        throw new CliExitError(
          `Invalid --medium "${opts.medium}". Expected one of: video, image, audio, mesh.`
        );
      }
      medium = normalized;
    }

    const { provider } = createCatalogProviderForContext(ctx);
    const entries = (
      await provider.listEntries({
        medium,
        endpoint: opts.endpoint,
        includeGated: opts.all,
      })
    ).sort(compareListEntries);

    if (isJsonMode(ctx)) {
      writeJson(
        ctx,
        entries.map(item => ({
          model: item.entry.requestName,
          id: item.modelId,
          name: item.modelName,
          medium: item.medium,
          endpoint: endpointPathToSlug(item.entry.path),
          path: item.entry.path,
          state: item.entry.state,
          ...(item.entry.reason ? { reason: item.entry.reason } : {}),
          ...(item.entry.reasonCode ? { reasonCode: item.entry.reasonCode } : {}),
          ...(item.entry.price !== undefined ? { price: item.entry.price } : {}),
        }))
      );
      return;
    }

    if (entries.length === 0) {
      writeStdout(ctx, 'No matching models found.');
      return;
    }

    const headers = opts.all
      ? ['MODEL', 'NAME', 'MEDIUM', 'ENDPOINT', 'STATE', 'PRICE']
      : ['MODEL', 'NAME', 'MEDIUM', 'ENDPOINT', 'PRICE'];

    const rows = entries.map(item => {
      const base = [
        item.entry.requestName,
        item.modelName,
        item.medium,
        endpointPathToSlug(item.entry.path),
      ];
      if (opts.all) {
        base.push(item.entry.state);
      }
      base.push(formatPrice(item.entry.price));
      return base;
    });

    writeStdout(ctx, formatTable(headers, rows));
  });

  addSharedOptions(
    models
      .command('describe <model>')
      .description('Show endpoints, pricing, and parameters for a model')
      .option('--endpoint <endpoint>', 'Filter to a specific endpoint')
  ).action(async (modelName: string, opts: { endpoint?: string }) => {
    const { provider } = createCatalogProviderForContext(ctx);
    const matches = await provider.findModelEntries(modelName, opts.endpoint);

    if (matches.length === 0) {
      const suffix = opts.endpoint ? ` on endpoint "${opts.endpoint}"` : '';
      throw new CliExitError(
        `Model "${modelName}" was not found${suffix}. Run \`runway models list\` to see available models.`
      );
    }

    if (isJsonMode(ctx)) {
      writeJson(
        ctx,
        matches.map(item => ({
          model: item.entry.requestName,
          id: item.modelId,
          name: item.modelName,
          medium: item.medium,
          endpoint: endpointPathToSlug(item.entry.path),
          path: item.entry.path,
          state: item.entry.state,
          ...(item.entry.reason ? { reason: item.entry.reason } : {}),
          ...(item.entry.price !== undefined ? { price: item.entry.price } : {}),
          ...(item.entry.inputSchema ? { inputSchema: item.entry.inputSchema } : {}),
        }))
      );
      return;
    }

    const sections: string[] = [];
    for (const item of matches) {
      const lines: string[] = [];
      lines.push(`${item.modelName} (${item.entry.requestName})`);
      lines.push(`Endpoint: ${endpointPathToSlug(item.entry.path)} (${item.entry.path})`);
      lines.push(`Medium:   ${item.medium}`);
      lines.push(`State:    ${item.entry.state}`);
      if (item.entry.reason) {
        lines.push(`Reason:   ${item.entry.reason}`);
      }
      const priceLine = formatPriceLine(item.entry.price);
      if (priceLine) {
        lines.push(`Price:    ${priceLine}`);
      }

      if (item.entry.inputSchema) {
        const fields = introspectSchema(item.entry.inputSchema);
        const flags = buildFlagsFromFields(fields);
        if (flags.length > 0) {
          lines.push('');
          const rows = flags.map(f => [
            `--${f.flag}`,
            f.descriptor.required ? 'yes' : 'no',
            formatFieldTypeSummary(f.descriptor),
            f.descriptor.defaultValue !== undefined
              ? JSON.stringify(f.descriptor.defaultValue)
              : '-',
          ]);
          lines.push(formatTable(['FLAG', 'REQ', 'TYPE', 'DEFAULT'], rows));
        }
      } else if (item.entry.state === 'available') {
        lines.push('');
        lines.push('(No input schema returned by server for this entry.)');
      }

      sections.push(lines.join('\n'));
    }

    writeStdout(ctx, sections.join('\n\n---\n\n'));
  });

  addSharedOptions(
    models.command('refresh').description('Force refresh the local model catalog cache')
  ).action(async () => {
    const { provider } = createCatalogProviderForContext(ctx);
    const json = isJsonMode(ctx);
    const spinner = createSpinner(ctx, { json });
    spinner.start('Refreshing model catalog...');

    const catalog = await provider.getCatalog({ forceRefresh: true });
    const entryCount = catalog.models.reduce((sum, m) => sum + m.entries.length, 0);
    const cacheWarning = provider.getLastCacheWriteError();

    spinner.succeed('Model catalog refreshed.');

    if (json) {
      writeJson(ctx, {
        refreshed: true,
        cached: !cacheWarning,
        models: catalog.models.length,
        entries: entryCount,
        cachePath: provider.getCacheFilePath(),
        ...(cacheWarning ? { cacheWarning } : {}),
      });
    } else if (cacheWarning) {
      writeStdout(
        ctx,
        `Fetched ${catalog.models.length} models (${entryCount} endpoints); cache not saved at ${provider.getCacheFilePath()}.`
      );
    } else {
      writeStdout(
        ctx,
        `Cached ${catalog.models.length} models (${entryCount} endpoints) at ${provider.getCacheFilePath()}`
      );
    }
  });
}
