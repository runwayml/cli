import type { Writable } from 'node:stream';
import type { FetchLike, RunwayClient, RunwayClientOptions } from './client/runway.js';
import { createRunwayClient } from './client/runway.js';
import type { PathOptions } from './config/paths.js';
import { createDebugFetch } from './output/debug.js';

export type OutputFormat = 'text' | 'json';
export type InstallMethod = 'npm' | 'binary' | 'homebrew';

export interface CliContext {
  stdout: Writable;
  stderr: Writable;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  stderrIsTTY: boolean;
  outputFormat?: OutputFormat;
  explicitJsonFlag?: boolean;
  explicitFormatFlag?: OutputFormat;
  quiet: boolean;
  debug: boolean;
  profile?: string;
  env: NodeJS.ProcessEnv;
  paths?: PathOptions;
  fetch?: FetchLike;
  pollIntervalMs?: number;
  jitterMs?: number;
  now?: () => number;
  promptSecret?: (prompt: string) => Promise<string>;
  readStdin?: () => string;
  createClient: (opts: RunwayClientOptions) => RunwayClient;
  onSigint?: (handler: () => void) => () => void;
  installMethod?: InstallMethod;
}

export class CliExitError extends Error {
  readonly exitCode: number;
  readonly alreadyPrinted: boolean;

  constructor(message: string, exitCode = 1, alreadyPrinted = false) {
    super(message);
    this.name = 'CliExitError';
    this.exitCode = exitCode;
    this.alreadyPrinted = alreadyPrinted;
  }
}

export function resolveOutputFormat(
  ctx: Pick<CliContext, 'outputFormat' | 'stdoutIsTTY'>
): OutputFormat {
  if (ctx.outputFormat) {
    return ctx.outputFormat;
  }
  return ctx.stdoutIsTTY ? 'text' : 'json';
}

export function isJsonMode(ctx: Pick<CliContext, 'outputFormat' | 'stdoutIsTTY'>): boolean {
  return resolveOutputFormat(ctx) === 'json';
}

export function parseOutputFormat(value: string): OutputFormat {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'text' || normalized === 'json') {
    return normalized;
  }
  throw new CliExitError(`Invalid --format value "${value}". Expected "text" or "json".`);
}

export function assertNonEmptyProfile(profile: string | undefined): void {
  if (profile !== undefined && profile.trim().length === 0) {
    throw new CliExitError('Option --profile cannot be empty.');
  }
}

export function applyRuntimeOptions(
  ctx: CliContext,
  opts: {
    format?: string;
    json?: boolean;
    quiet?: boolean;
    debug?: boolean;
    profile?: string;
  }
): void {
  if (opts.format !== undefined) {
    const parsed = parseOutputFormat(opts.format);
    if ((opts.json || ctx.explicitJsonFlag) && parsed !== 'json') {
      throw new CliExitError('Cannot combine --json with --format text.');
    }
    ctx.explicitFormatFlag = parsed;
    if (opts.json) {
      ctx.explicitJsonFlag = true;
    }
    ctx.outputFormat = parsed;
  } else if (opts.json) {
    if (ctx.explicitFormatFlag && ctx.explicitFormatFlag !== 'json') {
      throw new CliExitError('Cannot combine --json with --format text.');
    }
    ctx.explicitJsonFlag = true;
    ctx.outputFormat = 'json';
  }

  if (opts.quiet) {
    ctx.quiet = true;
  }
  if (opts.debug) {
    ctx.debug = true;
  }
  if (opts.profile?.trim()) {
    ctx.profile = opts.profile.trim();
  }
}

export function createDefaultContext(overrides?: Partial<CliContext>): CliContext {
  const baseFetch = overrides?.fetch;
  const stdout = overrides?.stdout ?? process.stdout;
  const stderr = overrides?.stderr ?? process.stderr;
  const inferredStdoutIsTTY =
    overrides?.stdoutIsTTY ?? Boolean((stdout as NodeJS.WriteStream).isTTY);
  const inferredStderrIsTTY =
    overrides?.stderrIsTTY ?? Boolean((stderr as NodeJS.WriteStream).isTTY);

  const ctx: CliContext = {
    stdout,
    stderr,
    stdinIsTTY: overrides?.stdinIsTTY ?? Boolean(process.stdin.isTTY),
    stdoutIsTTY: inferredStdoutIsTTY,
    stderrIsTTY: inferredStderrIsTTY,
    outputFormat: overrides?.outputFormat,
    quiet: overrides?.quiet ?? false,
    debug: overrides?.debug ?? false,
    profile: overrides?.profile,
    env: overrides?.env ?? process.env,
    paths: overrides?.paths,
    fetch: baseFetch,
    pollIntervalMs: overrides?.pollIntervalMs,
    jitterMs: overrides?.jitterMs,
    now: overrides?.now,
    promptSecret: overrides?.promptSecret,
    readStdin: overrides?.readStdin,
    installMethod: overrides?.installMethod,
    createClient:
      overrides?.createClient ??
      (opts => {
        const effectiveFetch = opts.fetch ?? baseFetch ?? globalThis.fetch;
        const wrappedFetch = ctx.debug
          ? createDebugFetch(effectiveFetch, ctx, [opts.apiKey])
          : effectiveFetch;
        return createRunwayClient({ ...opts, fetch: wrappedFetch });
      }),
    onSigint:
      overrides?.onSigint ??
      (handler => {
        process.on('SIGINT', handler);
        return () => process.off('SIGINT', handler);
      }),
  };

  return ctx;
}
