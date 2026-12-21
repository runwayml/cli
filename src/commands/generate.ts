import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { DEFAULT_CATALOG_TTL_MS, getCatalogCachePath, readCatalogCache } from '../catalog/cache.js';
import { CatalogProvider } from '../catalog/provider.js';
import {
  type CatalogEntryWithModel,
  endpointPathToSlug,
  extractCatalogEndpoints,
  normalizeEndpointPath,
  type PublicModelCatalogResponse,
} from '../catalog/types.js';
import {
  detectMediaExtensionFromMagicBytes,
  type GenerateTaskResponse,
  type RunwayClient,
} from '../client/runway.js';
import { resolveAuth } from '../config/auth.js';
import {
  applyRuntimeOptions,
  assertNonEmptyProfile,
  type CliContext,
  CliExitError,
  isJsonMode,
} from '../context.js';
import { logDebug } from '../output/debug.js';
import {
  createSpinner,
  writeJson,
  writeNotice,
  writeStderr,
  writeStdout,
} from '../output/format.js';
import {
  applyUploadedMediaUris,
  buildRequestBody,
  collectLocalMediaLocations,
  expandTilde,
  FlagParseError,
  type LocalMediaLocation,
  loadInputJson,
  substituteMediaPlaceholders,
  UnknownFlagError,
} from '../schema/bodyBuilder.js';
import {
  buildFlagsFromFields,
  formatGenerateCliOptionLines,
  formatModelHelp,
} from '../schema/flagBuilder.js';
import { introspectSchema } from '../schema/introspect.js';
import { formatValidationErrors, validateRequestBody } from '../schema/validator.js';
import { createCatalogProviderForContext } from './common.js';
import {
  formatCliArg,
  parseTimeoutSeconds,
  resolveResumeProfile,
  waitForTaskAndHandleOutput,
} from './tasks.js';

export interface ParsedGenerateArgs {
  endpoint?: string;
  model?: string;
  inputFile?: string;
  params: string[];
  outputPath?: string;
  wait: boolean;
  timeoutSeconds: number;
  tags: string[];
  dryRun: boolean;
  noValidate: boolean;
  json: boolean;
  format?: string;
  formatValues: string[];
  quiet: boolean;
  debug: boolean;
  profile?: string;
  help: boolean;
  dynamicArgs: string[];
}

export function parseGenerateCliArgs(rawArgs: string[]): ParsedGenerateArgs {
  const result: ParsedGenerateArgs = {
    params: [],
    wait: true,
    timeoutSeconds: 600,
    tags: [],
    dryRun: false,
    noValidate: false,
    json: false,
    formatValues: [],
    quiet: false,
    debug: false,
    help: false,
    dynamicArgs: [],
  };

  let seenFirstFlag = false;

  const consumeValue = (
    flag: string,
    inlineVal: string | undefined,
    idx: number
  ): { val: string; nextIdx: number } => {
    if (inlineVal !== undefined) {
      return { val: inlineVal, nextIdx: idx };
    }
    const next = rawArgs[idx + 1];
    if (next === undefined || next.startsWith('--') || /^-[a-zA-Z]$/.test(next)) {
      throw new CliExitError(
        `Option ${flag} requires a value (use ${flag}=<value> if the value starts with "-").`
      );
    }
    return { val: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;

    if (!seenFirstFlag && !arg.startsWith('-')) {
      result.endpoint = arg;
      seenFirstFlag = true;
      continue;
    }

    if (arg === '-h' || arg === '--help') {
      result.help = true;
      seenFirstFlag = true;
      continue;
    }

    if (arg === '--dry-run') {
      result.dryRun = true;
      seenFirstFlag = true;
      continue;
    }

    if (arg === '--no-validate') {
      result.noValidate = true;
      seenFirstFlag = true;
      continue;
    }

    if (arg === '--no-wait') {
      result.wait = false;
      seenFirstFlag = true;
      continue;
    }

    if (arg === '--wait') {
      result.wait = true;
      seenFirstFlag = true;
      continue;
    }

    if (arg === '--json') {
      result.json = true;
      seenFirstFlag = true;
      continue;
    }

    if (arg === '--format' || arg.startsWith('--format=')) {
      seenFirstFlag = true;
      const inlineVal = arg.startsWith('--format=') ? arg.slice('--format='.length) : undefined;
      const { val, nextIdx } = consumeValue('--format', inlineVal, i);
      result.format = val;
      result.formatValues.push(val);
      i = nextIdx;
      continue;
    }

    if (arg === '-q' || arg === '--quiet') {
      result.quiet = true;
      seenFirstFlag = true;
      continue;
    }

    if (arg === '--debug') {
      result.debug = true;
      seenFirstFlag = true;
      continue;
    }

    if (arg === '--profile' || arg.startsWith('--profile=')) {
      seenFirstFlag = true;
      const inlineVal = arg.startsWith('--profile=') ? arg.slice('--profile='.length) : undefined;
      const { val, nextIdx } = consumeValue('--profile', inlineVal, i);
      result.profile = val;
      i = nextIdx;
      continue;
    }

    if (arg === '-o' || arg === '--output' || arg.startsWith('--output=')) {
      seenFirstFlag = true;
      const inlineVal = arg.startsWith('--output=') ? arg.slice('--output='.length) : undefined;
      const { val, nextIdx } = consumeValue('--output', inlineVal, i);
      result.outputPath = val;
      i = nextIdx;
      continue;
    }

    if (arg === '--model' || arg.startsWith('--model=')) {
      seenFirstFlag = true;
      const inlineVal = arg.startsWith('--model=') ? arg.slice('--model='.length) : undefined;
      const { val, nextIdx } = consumeValue('--model', inlineVal, i);
      result.model = val;
      i = nextIdx;
      continue;
    }

    if (arg === '--input' || arg.startsWith('--input=')) {
      seenFirstFlag = true;
      const inlineVal = arg.startsWith('--input=') ? arg.slice('--input='.length) : undefined;
      const { val, nextIdx } = consumeValue('--input', inlineVal, i);
      result.inputFile = val;
      i = nextIdx;
      continue;
    }

    if (arg === '--param' || arg.startsWith('--param=')) {
      seenFirstFlag = true;
      const inlineVal = arg.startsWith('--param=') ? arg.slice('--param='.length) : undefined;
      const { val, nextIdx } = consumeValue('--param', inlineVal, i);
      result.params.push(val);
      i = nextIdx;
      continue;
    }

    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      seenFirstFlag = true;
      const inlineVal = arg.startsWith('--timeout=') ? arg.slice('--timeout='.length) : undefined;
      const { val, nextIdx } = consumeValue('--timeout', inlineVal, i);
      result.timeoutSeconds = parseTimeoutSeconds(val);
      i = nextIdx;
      continue;
    }

    if (arg === '--tag' || arg.startsWith('--tag=')) {
      seenFirstFlag = true;
      const inlineVal = arg.startsWith('--tag=') ? arg.slice('--tag='.length) : undefined;
      const { val, nextIdx } = consumeValue('--tag', inlineVal, i);
      result.tags.push(val);
      i = nextIdx;
      continue;
    }

    seenFirstFlag = true;
    result.dynamicArgs.push(arg);
  }

  return result;
}

const HELP_CATALOG_FETCH_TIMEOUT_MS = 3000;

// Best-effort catalog for help and hints: fresh cache, else a quick silent fetch, else an expired cache
async function resolveHelpCatalog(
  ctx: CliContext
): Promise<PublicModelCatalogResponse | undefined> {
  let resolved: ReturnType<typeof resolveAuth>;
  try {
    resolved = resolveAuth({
      ...ctx.paths,
      env: ctx.env,
      profile: ctx.profile,
    });
  } catch {
    return undefined;
  }

  if (!resolved.apiKey) {
    return undefined;
  }

  const cachePath = getCatalogCachePath(resolved.apiKey, resolved.baseURL, resolved.runwayVersion, {
    ...ctx.paths,
    env: ctx.env,
  });
  const cached = readCatalogCache(cachePath);
  const now = ctx.now?.() ?? Date.now();

  if (cached && now - cached.fetchedAt < DEFAULT_CATALOG_TTL_MS) {
    if (extractCatalogEndpoints(cached.catalog).length > 0) {
      return cached.catalog;
    }
  }

  // Cold or expired cache + authenticated: try a quick silent fetch without spinners or errors
  try {
    const client = ctx.createClient({
      apiKey: resolved.apiKey,
      baseURL: resolved.baseURL,
      runwayVersion: resolved.runwayVersion,
      timeout: HELP_CATALOG_FETCH_TIMEOUT_MS,
      maxRetries: 0,
    });
    const provider = new CatalogProvider(client, {
      ...ctx.paths,
      env: ctx.env,
      now: ctx.now,
      debug: msg => logDebug(ctx, 'catalog', msg, [resolved.apiKey!]),
    });
    const catalog = await provider.getCatalog();
    return extractCatalogEndpoints(catalog).length > 0 ? catalog : undefined;
  } catch (err) {
    logDebug(
      ctx,
      'generate',
      `help catalog fetch skipped: ${err instanceof Error ? err.message : String(err)}`,
      [resolved.apiKey]
    );
  }

  // Fall back to expired disk cache if present
  if (cached) {
    if (extractCatalogEndpoints(cached.catalog).length > 0) {
      return cached.catalog;
    }
  }

  return undefined;
}

// The model's request name when `name` is a model (by request name or catalog id), not an endpoint
function findModelRequestName(
  catalog: PublicModelCatalogResponse,
  name: string
): string | undefined {
  for (const model of catalog.models) {
    const byRequestName = model.entries.find(entry => entry.requestName === name);
    if (byRequestName) {
      return byRequestName.requestName;
    }
    if (model.id === name && model.entries.length > 0) {
      return model.entries[0]!.requestName;
    }
  }
  return catalog.ungroupedEntries?.find(entry => entry.requestName === name)?.requestName;
}

function formatGeneralGenerateHelp(endpointPaths?: string[]): string {
  const endpointsLine =
    endpointPaths && endpointPaths.length > 0
      ? endpointPaths.map(endpointPathToSlug).join(', ')
      : 'Run `runway models list` to see available endpoints and models.';
  return [
    'Usage: runway generate [endpoint] --model <model> [model-specific flags...]',
    '',
    'Run any Runway generation endpoint dynamically from its live JSON Schema.',
    'If [endpoint] is omitted, it is inferred automatically when --model maps to a single endpoint.',
    '',
    'For model-specific flags, run:',
    '  runway generate [endpoint] --model <model> --help',
    '',
    'Available endpoints:',
    `  ${endpointsLine}`,
    '',
    'Standard Options:',
    ...formatGenerateCliOptionLines({
      padWidth: 25,
      helpDescription: 'Show help (or model-specific help when --model is provided)',
    }),
  ].join('\n');
}

async function resolveTargetEntry(
  provider: CatalogProvider,
  modelName: string,
  endpointInput?: string
): Promise<CatalogEntryWithModel> {
  const matches = await provider.findModelEntries(modelName, endpointInput);

  if (matches.length === 0) {
    const epNote = endpointInput ? ` on endpoint "${endpointInput}"` : '';
    throw new CliExitError(
      `Model "${modelName}" was not found${epNote}. Run \`runway models list\` to see available models.`
    );
  }

  // Exact requestName match takes precedence over catalog modelId
  const exactRequestMatches = matches.filter(m => m.entry.requestName === modelName);
  const candidates = exactRequestMatches.length > 0 ? exactRequestMatches : matches;

  const available = candidates.filter(m => m.entry.state === 'available');
  const gated = candidates.filter(m => m.entry.state === 'gated');

  if (available.length === 0 && gated.length > 0) {
    const staleGated = gated.filter(m =>
      provider.isStaleForValidation(m.entry.requestName, m.entry.path)
    );
    if (staleGated.length > 0) {
      const refreshedEntries = (
        await Promise.all(
          staleGated.map(m => provider.refreshModelEntry(m.entry.requestName, m.entry.path))
        )
      ).filter(
        (m): m is CatalogEntryWithModel =>
          m !== undefined && m !== null && m.entry.state === 'available'
      );

      if (refreshedEntries.length === 1) {
        return refreshedEntries[0]!;
      }
      if (refreshedEntries.length > 1) {
        if (endpointInput) {
          const normalized = normalizeEndpointPath(endpointInput);
          const exactEp = refreshedEntries.find(m => m.entry.path === normalized);
          if (exactEp) {
            return exactEp;
          }
        }
        const slugs = refreshedEntries.map(m => endpointPathToSlug(m.entry.path));
        throw new CliExitError(
          `Model "${modelName}" is available on multiple endpoints: ${slugs.join(', ')}.\n` +
            `Specify one explicitly, e.g.: runway generate ${slugs[0]} --model ${modelName} ...`
        );
      }
    }
    const first = gated[0]!;
    const reason = first.entry.reason ?? 'Model is gated for this workspace.';
    throw new CliExitError(
      `Model "${first.entry.requestName}" on ${endpointPathToSlug(first.entry.path)} is unavailable: ${reason}`
    );
  }

  if (available.length === 1) {
    return available[0]!;
  }

  if (endpointInput) {
    const normalized = normalizeEndpointPath(endpointInput);
    const exactEp = available.find(m => m.entry.path === normalized);
    if (exactEp) {
      return exactEp;
    }
  }

  const slugs = available.map(m => endpointPathToSlug(m.entry.path));
  throw new CliExitError(
    `Model "${modelName}" is available on multiple endpoints: ${slugs.join(', ')}.\n` +
      `Specify one explicitly, e.g.: runway generate ${slugs[0]} --model ${modelName} ...`
  );
}

interface BuiltAndValidated {
  body: Record<string, unknown>;
  localMedia: LocalMediaLocation[];
  placeholderBody: Record<string, unknown>;
}

function modelSchemaDefinesFormat(schema: CatalogEntryWithModel['entry']['inputSchema']): boolean {
  return Boolean(schema?.properties && Object.hasOwn(schema.properties, 'format'));
}

function parseAndValidateForEntry(
  entry: CatalogEntryWithModel,
  parsed: ParsedGenerateArgs,
  baseInput?: Record<string, unknown>
):
  | { ok: true; data: BuiltAndValidated }
  | { ok: false; error: Error; retryableOnStaleCache: boolean } {
  const schema = entry.entry.inputSchema;
  if (!schema) {
    return {
      ok: false,
      error: new CliExitError(
        `No input schema available for model "${entry.entry.requestName}" on ${entry.entry.path}.`
      ),
      retryableOnStaleCache: true,
    };
  }

  const fields = introspectSchema(schema);
  const flags = buildFlagsFromFields(fields);
  const dynamicArgs = modelSchemaDefinesFormat(schema)
    ? [...parsed.dynamicArgs, ...parsed.formatValues.flatMap(val => ['--format', val])]
    : parsed.dynamicArgs;

  let body: Record<string, unknown>;
  try {
    body = buildRequestBody({
      modelName: entry.entry.requestName,
      flags,
      dynamicArgs,
      baseInput,
      params: parsed.params,
    });
  } catch (err) {
    if (err instanceof UnknownFlagError) {
      return { ok: false, error: err, retryableOnStaleCache: true };
    }
    if (err instanceof FlagParseError) {
      return { ok: false, error: err, retryableOnStaleCache: true };
    }
    throw err;
  }

  const localMedia = collectLocalMediaLocations(body, schema);
  const placeholderBody = substituteMediaPlaceholders(body, localMedia);

  if (!parsed.noValidate) {
    const validation = validateRequestBody(placeholderBody, schema);
    if (!validation.valid) {
      const issues = validation.issues.map(issue => {
        if (
          issue.field === 'format' &&
          modelSchemaDefinesFormat(schema) &&
          typeof body.format === 'string' &&
          (body.format.toLowerCase() === 'json' || body.format.toLowerCase() === 'text')
        ) {
          return {
            ...issue,
            message: `${issue.message} (for CLI output format, use --json or pass --format before "generate")`,
          };
        }
        return issue;
      });
      return {
        ok: false,
        error: new CliExitError(formatValidationErrors(issues, entry.entry.requestName)),
        retryableOnStaleCache: true,
      };
    }
  }

  return {
    ok: true,
    data: { body, localMedia, placeholderBody },
  };
}

export const MIN_EPHEMERAL_UPLOAD_BYTES = 512;

function resolveUniqueLocalMediaFiles(locations: LocalMediaLocation[]): string[] {
  const uniqueFiles: string[] = [];
  const seen = new Set<string>();
  for (const loc of locations) {
    const resolved = path.resolve(expandTilde(loc.localPath));
    if (seen.has(resolved)) {
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new CliExitError(`Local media file not found: ${loc.localPath}`);
    }
    if (!stat.isFile()) {
      throw new CliExitError(`Local media path is not a regular file: ${loc.localPath}`);
    }
    if (path.extname(resolved) === '' && !detectMediaExtensionFromMagicBytes(resolved)) {
      throw new CliExitError(
        `Cannot upload extensionless file "${loc.localPath}": unrecognized media format. Add a file extension (e.g. .png, .jpg, .mp4, .mp3) or provide a supported media file.`
      );
    }
    if (stat.size < MIN_EPHEMERAL_UPLOAD_BYTES) {
      throw new CliExitError(
        `Local media file "${loc.localPath}" is ${stat.size} bytes; uploads must be at least ${MIN_EPHEMERAL_UPLOAD_BYTES} bytes.`
      );
    }
    seen.add(resolved);
    uniqueFiles.push(resolved);
  }
  return uniqueFiles;
}

async function uploadLocalMediaFiles(
  ctx: CliContext,
  client: RunwayClient,
  locations: LocalMediaLocation[],
  json: boolean
): Promise<Map<string, string>> {
  const uploaded = new Map<string, string>();
  if (locations.length === 0) {
    return uploaded;
  }

  // Deduplicate identical file paths so the same local image isn't uploaded twice
  const uniqueFiles = resolveUniqueLocalMediaFiles(locations);

  const label =
    uniqueFiles.length === 1
      ? path.basename(uniqueFiles[0]!)
      : `${uniqueFiles.length} local media files`;
  const spinner = createSpinner(ctx, { json });
  spinner.start(`Uploading ${label}...`);
  try {
    const results = await Promise.all(
      uniqueFiles.map(async filePath => {
        const { uri } = await client.uploadEphemeral(filePath);
        return [filePath, uri] as const;
      })
    );
    for (const [filePath, uri] of results) {
      uploaded.set(filePath, uri);
    }
    spinner.succeed(`Uploaded ${label}`);
  } catch (err) {
    spinner.fail(`Failed to upload ${label}`);
    throw err;
  }

  return uploaded;
}

export function registerGenerateCommand(
  program: Command,
  ctx: CliContext,
  onCommandReady?: () => void
): void {
  program
    .command('generate')
    .description('Generate media using any Runway model (schema-driven flags)')
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .passThroughOptions(true)
    .helpOption(false)
    .action(async (_opts: unknown, cmd: Command) => {
      const parsed = parseGenerateCliArgs(cmd.args);
      assertNonEmptyProfile(parsed.profile);
      // Defer `--format` validation until we know whether the target model defines its own `format` field
      applyRuntimeOptions(ctx, {
        format: parsed.model ? undefined : parsed.format,
        json: parsed.json,
        quiet: parsed.quiet,
        debug: parsed.debug,
        profile: parsed.profile,
      });

      // General help when `--help` is passed without `--model`
      if (parsed.help && !parsed.model) {
        const catalog = await resolveHelpCatalog(ctx);
        writeStdout(
          ctx,
          formatGeneralGenerateHelp(catalog ? extractCatalogEndpoints(catalog) : undefined)
        );
        const positionalModel =
          catalog && parsed.endpoint ? findModelRequestName(catalog, parsed.endpoint) : undefined;
        if (positionalModel && !ctx.quiet) {
          writeStderr(
            ctx,
            `\n"${parsed.endpoint}" is a model, not an endpoint. For its options, run:\n` +
              `  runway generate --model ${positionalModel} --help`
          );
        }
        return;
      }

      if (!parsed.model) {
        // A model name in the endpoint position is an easy slip; point at the right flag
        const catalog = parsed.endpoint ? await resolveHelpCatalog(ctx) : undefined;
        const positionalModel =
          catalog && parsed.endpoint ? findModelRequestName(catalog, parsed.endpoint) : undefined;
        if (positionalModel) {
          throw new CliExitError(
            `"${parsed.endpoint}" is a model, not an endpoint. Pass it with --model:\n` +
              `  runway generate --model ${positionalModel} [options]`
          );
        }
        throw new CliExitError(
          'Missing required option --model <name>.\nRun `runway generate --help` or `runway models list` for usage.'
        );
      }

      let baseInput: Record<string, unknown> | undefined;
      if (!parsed.help) {
        if (parsed.inputFile !== undefined && parsed.inputFile.length === 0) {
          throw new CliExitError('Option --input cannot be empty. Provide a file path or "-".');
        }
        if (parsed.outputPath !== undefined && parsed.outputPath.length === 0) {
          throw new CliExitError('--output path cannot be empty.');
        }
        if (!parsed.wait && parsed.outputPath !== undefined) {
          throw new CliExitError(
            'Cannot combine --no-wait with --output. Wait for the task to finish or omit --output.'
          );
        }
        // Read `--input` (especially stdin `-`) once up front before any catalog network call
        if (parsed.inputFile) {
          baseInput = loadInputJson(parsed.inputFile, ctx.readStdin);
        }
        onCommandReady?.();
      }

      const { provider, client, auth } = createCatalogProviderForContext(ctx);
      let target = await resolveTargetEntry(provider, parsed.model, parsed.endpoint);

      // If `--format` is not a CLI format ("text"|"json") and the cached schema doesn't define
      // `format`, refresh a stale entry before rejecting in case the model added a `format` field.
      if (
        parsed.format !== undefined &&
        !modelSchemaDefinesFormat(target.entry.inputSchema) &&
        parsed.format.toLowerCase() !== 'text' &&
        parsed.format.toLowerCase() !== 'json' &&
        provider.isStaleForValidation(target.entry.requestName, target.entry.path)
      ) {
        const refreshed = await provider.refreshModelEntry(
          target.entry.requestName,
          target.entry.path
        );
        if (refreshed && refreshed.entry.state === 'available') {
          target = refreshed;
        }
      }

      if (!modelSchemaDefinesFormat(target.entry.inputSchema) && parsed.format !== undefined) {
        applyRuntimeOptions(ctx, { format: parsed.format, json: parsed.json });
      }

      // Dynamic model-specific `--help`
      if (parsed.help) {
        if (
          !target.entry.inputSchema &&
          provider.isStaleForValidation(target.entry.requestName, target.entry.path)
        ) {
          const refreshed = await provider.refreshModelEntry(
            target.entry.requestName,
            target.entry.path
          );
          if (refreshed && refreshed.entry.state === 'available') {
            target = refreshed;
          }
        }
        if (!target.entry.inputSchema) {
          throw new CliExitError(
            `No input schema available for model "${target.entry.requestName}" on ${target.entry.path}.`
          );
        }
        const fields = introspectSchema(target.entry.inputSchema);
        const flags = buildFlagsFromFields(fields);
        writeStdout(
          ctx,
          formatModelHelp({
            endpointPath: target.entry.path,
            modelName: target.entry.requestName,
            displayName: target.modelName,
            entry: target.entry,
            flags,
          })
        );
        return;
      }

      // Parse & validate locally (using placeholders for local media paths)
      let attempt = parseAndValidateForEntry(target, parsed, baseInput);

      // Stale-cache validation miss: refresh this single model once if cache age > 60s
      if (
        !attempt.ok &&
        attempt.retryableOnStaleCache &&
        provider.isStaleForValidation(target.entry.requestName, target.entry.path)
      ) {
        const refreshed = await provider.refreshModelEntry(
          target.entry.requestName,
          target.entry.path
        );
        if (refreshed && refreshed.entry.state === 'available') {
          target = refreshed;
          if (!modelSchemaDefinesFormat(target.entry.inputSchema) && parsed.format !== undefined) {
            applyRuntimeOptions(ctx, { format: parsed.format, json: parsed.json });
          }
          attempt = parseAndValidateForEntry(target, parsed, baseInput);
        }
      }

      if (!attempt.ok) {
        throw attempt.error;
      }

      const { body, localMedia } = attempt.data;
      const json = isJsonMode(ctx);

      // `--dry-run`: verify local files exist and print resolved request body without uploading or submitting
      if (parsed.dryRun) {
        resolveUniqueLocalMediaFiles(localMedia);
        const payload = {
          endpoint: target.entry.path,
          body,
          ...(localMedia.length > 0
            ? {
                localUploads: localMedia.map(l => ({
                  field: l.path.join('.'),
                  file: l.localPath,
                  mediaType: l.mediaType,
                })),
              }
            : {}),
          ...(parsed.tags.length > 0 ? { tags: parsed.tags } : {}),
        };
        if (json) {
          writeJson(ctx, payload);
        } else {
          writeStdout(ctx, `POST ${target.entry.path}`);
          if (parsed.tags.length > 0) {
            writeStdout(ctx, `X-Runway-Tags: ${parsed.tags.join(',')}`);
          }
          writeStdout(ctx, JSON.stringify(body, null, 2));
          if (localMedia.length > 0) {
            writeNotice(
              ctx,
              `Dry run: ${localMedia.length} local file(s) would be uploaded before submission.`
            );
          }
        }
        return;
      }

      // Upload local media files and substitute returned `runway://` URIs
      let finalBody = body;
      if (localMedia.length > 0) {
        const uploadedMap = await uploadLocalMediaFiles(ctx, client, localMedia, json);
        finalBody = applyUploadedMediaUris(body, localMedia, uploadedMap);
      }

      const headers: Record<string, string> = {};
      if (parsed.tags.length > 0) {
        headers['X-Runway-Tags'] = parsed.tags.join(',');
      }

      const submitSpinner = createSpinner(ctx, { json });
      submitSpinner.start(
        `Submitting ${target.entry.requestName} task to ${endpointPathToSlug(target.entry.path)}...`
      );

      let created: GenerateTaskResponse;
      try {
        created = await client.post<GenerateTaskResponse>(target.entry.path, finalBody, {
          headers: Object.keys(headers).length > 0 ? headers : undefined,
        });
      } catch (err) {
        submitSpinner.fail('Task submission failed.');
        throw err;
      }

      submitSpinner.succeed(`Task submitted: ${created.id}`);

      if (!parsed.wait) {
        if (json) {
          writeJson(ctx, created);
        } else {
          writeStdout(ctx, `Task ID:  ${created.id}`);
          if (created.estimatedCost) {
            writeStdout(ctx, `Est Cost: ${created.estimatedCost.credits} credits`);
          }
        }
        if (!ctx.quiet) {
          const resumeProfile = resolveResumeProfile(ctx, auth);
          const profileFlag = resumeProfile ? ` --profile ${formatCliArg(resumeProfile)}` : '';
          writeStderr(ctx, `  Wait for result: runway tasks wait ${created.id}${profileFlag}`);
          writeStderr(ctx, `  Check status:    runway tasks get ${created.id}${profileFlag}`);
        }
        return;
      }

      await waitForTaskAndHandleOutput({
        ctx,
        client,
        taskId: created.id,
        timeoutSeconds: parsed.timeoutSeconds,
        outputPath: parsed.outputPath,
        profileName: resolveResumeProfile(ctx, auth),
        json,
      });
    });
}
