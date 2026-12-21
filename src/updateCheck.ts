import fs from 'node:fs';
import path from 'node:path';
import pc from 'picocolors';
import type { FetchLike } from './client/runway.js';
import { getCacheDir } from './config/paths.js';
import { type CliContext, type InstallMethod, isJsonMode } from './context.js';
import { logDebug } from './output/debug.js';
import { writeStderr } from './output/format.js';
import { CLI_NAME, CLI_REPO, CLI_VERSION } from './version.js';

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_CHECK_TIMEOUT_MS = 1500;
export const NPM_REGISTRY_BASE_URL = 'https://registry.npmjs.org';
export const HOMEBREW_FORMULA = 'runwayml/tap/runway';

export interface UpdateCheckCache {
  lastCheckedAt: number;
  latestVersion?: string;
}

export interface UpdateCheckOptions {
  packageName?: string;
  currentVersion?: string;
  repo?: string;
  registryBaseUrl?: string;
  intervalMs?: number;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  fetch?: FetchLike;
}

export interface UpdateCheckHandle {
  finishAndNotify(): Promise<void>;
  abort(): void;
}

function isTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

export function shouldCheckForUpdates(
  ctx: Pick<CliContext, 'stdoutIsTTY' | 'stderrIsTTY' | 'outputFormat' | 'quiet' | 'env'>
): boolean {
  if (!ctx.stdoutIsTTY || !ctx.stderrIsTTY) {
    return false;
  }
  if (isJsonMode(ctx)) {
    return false;
  }
  if (ctx.quiet) {
    return false;
  }
  if (isTruthyEnv(ctx.env.CI)) {
    return false;
  }
  if (isTruthyEnv(ctx.env.NO_UPDATE_NOTIFIER)) {
    return false;
  }
  if (isTruthyEnv(ctx.env.RUNWAY_NO_UPDATE_CHECK)) {
    return false;
  }
  if (isTruthyEnv(ctx.env.VITEST)) {
    return false;
  }
  return true;
}

export function parseSemver(version: string): [number, number, number] | null {
  const cleaned = version.trim().replace(/^v/, '');
  const withoutBuild = cleaned.split('+')[0] ?? cleaned;
  // Ignore pre-release versions (e.g. 1.0.0-beta.1) so we don't nag stable users
  if (withoutBuild.includes('-')) {
    return null;
  }
  const parts = withoutBuild.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const nums = parts.map(p => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (nums.some(n => !Number.isInteger(n) || n < 0)) {
    return null;
  }
  return [nums[0]!, nums[1]!, nums[2]!];
}

export function isNewerVersion(latest: string, current: string): boolean {
  const l = parseSemver(latest);
  const currentWithoutBuild = current.trim().replace(/^v/, '').split('+')[0] ?? '';
  const currentIsPrerelease = currentWithoutBuild.includes('-');
  // Allow current to be a pre-release by stripping any -prerelease suffix for baseline comparison
  const c = parseSemver(currentWithoutBuild.replace(/-.*$/, ''));
  if (!l || !c) {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    if (l[i]! > c[i]!) return true;
    if (l[i]! < c[i]!) return false;
  }
  // SemVer §11: a stable release has higher precedence than a prerelease of the same version
  return currentIsPrerelease;
}

const KNOWN_HOMEBREW_PREFIXES = ['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew'];

function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/');
}

function safeRealpath(target: string, realpathImpl: (p: string) => string): string {
  try {
    return realpathImpl(target);
  } catch {
    return target;
  }
}

export function isHomebrewBinaryPath(
  execPath: string,
  opts?: {
    env?: NodeJS.ProcessEnv;
    realpath?: (p: string) => string;
  }
): boolean {
  if (!execPath) {
    return false;
  }
  const realpathImpl = opts?.realpath ?? fs.realpathSync;
  const resolved = normalizePosixPath(safeRealpath(execPath, realpathImpl));

  const prefixes = [...KNOWN_HOMEBREW_PREFIXES];
  const customPrefix = opts?.env?.HOMEBREW_PREFIX?.trim();
  if (customPrefix && path.isAbsolute(customPrefix)) {
    prefixes.push(customPrefix);
    const resolvedPrefix = safeRealpath(customPrefix, realpathImpl);
    if (resolvedPrefix !== customPrefix) {
      prefixes.push(resolvedPrefix);
    }
  }

  for (const prefix of prefixes) {
    const cleanPrefix = normalizePosixPath(prefix).replace(/\/+$/, '');
    if (!cleanPrefix) {
      continue;
    }
    const cellarPrefix = `${cleanPrefix}/Cellar/runway/`;
    if (resolved.startsWith(cellarPrefix)) {
      const remainder = resolved.slice(cellarPrefix.length);
      if (/^[^/]+\/bin\/runway$/i.test(remainder)) {
        return true;
      }
    }
  }

  return false;
}

export function detectInstallMethod(opts?: {
  override?: InstallMethod;
  execPath?: string;
  argv1?: string;
  env?: NodeJS.ProcessEnv;
  realpath?: (p: string) => string;
}): InstallMethod {
  if (opts?.override) {
    return opts.override;
  }
  const execPath = opts?.execPath ?? process.execPath ?? '';
  if (isHomebrewBinaryPath(execPath, { env: opts?.env ?? process.env, realpath: opts?.realpath })) {
    return 'homebrew';
  }
  const argv1 = opts?.argv1 ?? process.argv[1] ?? '';
  if (argv1.includes('$bunfs') || argv1.includes('~BUN')) {
    return 'binary';
  }
  const execBase = path.basename(execPath);
  if (/^runway(\.exe)?$/i.test(execBase)) {
    return 'binary';
  }
  return 'npm';
}

export function getUpgradeCommand(
  installMethod: InstallMethod,
  packageName = CLI_NAME,
  repo = CLI_REPO,
  platform: NodeJS.Platform = process.platform
): string {
  if (installMethod === 'homebrew') {
    return `brew upgrade ${HOMEBREW_FORMULA}`;
  }
  if (installMethod === 'binary') {
    if (platform === 'win32') {
      return `https://github.com/${repo}/releases/latest`;
    }
    return `curl -fsSL https://raw.githubusercontent.com/${repo}/main/install.sh | sh`;
  }
  return `npm install -g ${packageName}@latest`;
}

export function getUpdateCheckCachePath(ctx: Pick<CliContext, 'paths' | 'env'>): string {
  return path.join(getCacheDir({ ...ctx.paths, env: ctx.env }), 'update-check.json');
}

export function readUpdateCheckCache(cachePath: string): UpdateCheckCache | null {
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Partial<UpdateCheckCache>;
    if (typeof obj.lastCheckedAt !== 'number' || !Number.isFinite(obj.lastCheckedAt)) {
      return null;
    }
    return {
      lastCheckedAt: obj.lastCheckedAt,
      latestVersion:
        typeof obj.latestVersion === 'string' && obj.latestVersion.trim()
          ? obj.latestVersion.trim()
          : undefined,
    };
  } catch {
    return null;
  }
}

export function writeUpdateCheckCache(cachePath: string, data: UpdateCheckCache): void {
  try {
    const dir = path.dirname(cachePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(data)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, cachePath);
    fs.chmodSync(cachePath, 0o600);
  } catch {
    // Never fail a CLI command because cache dir is read-only or unavailable
  }
}

export function formatUpdateNotice(opts: {
  currentVersion: string;
  latestVersion: string;
  upgradeCommand: string;
  useColor?: boolean;
}): string {
  const { currentVersion, latestVersion, upgradeCommand, useColor = true } = opts;
  const isUrl = upgradeCommand.startsWith('https://');
  if (!useColor) {
    return isUrl
      ? `\nUpdate available: ${currentVersion} -> ${latestVersion}. Download the latest release at ${upgradeCommand}`
      : `\nUpdate available: ${currentVersion} -> ${latestVersion}. Run \`${upgradeCommand}\` to update.`;
  }
  return isUrl
    ? `\n${pc.yellow('Update available:')} ${pc.dim(currentVersion)} -> ${pc.green(latestVersion)}. Download the latest release at ${pc.cyan(upgradeCommand)}`
    : `\n${pc.yellow('Update available:')} ${pc.dim(currentVersion)} -> ${pc.green(latestVersion)}. Run ${pc.cyan(upgradeCommand)} to update.`;
}

async function fetchLatestNpmVersion(
  packageName: string,
  registryBaseUrl: string,
  fetchImpl: FetchLike,
  timeoutMs: number,
  controller: AbortController
): Promise<string | undefined> {
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }

  try {
    const url = `${registryBaseUrl.replace(/\/+$/, '')}/${encodeURIComponent(packageName)}/latest`;
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      return undefined;
    }
    const data = (await response.json()) as { version?: unknown };
    return typeof data?.version === 'string' && data.version.trim()
      ? data.version.trim()
      : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function startUpdateCheck(ctx: CliContext, opts?: UpdateCheckOptions): UpdateCheckHandle {
  if (!shouldCheckForUpdates(ctx)) {
    return {
      async finishAndNotify() {},
      abort() {},
    };
  }

  const packageName = opts?.packageName ?? CLI_NAME;
  const currentVersion = opts?.currentVersion ?? CLI_VERSION;
  const repo = opts?.repo ?? CLI_REPO;
  const registryBaseUrl = opts?.registryBaseUrl ?? NPM_REGISTRY_BASE_URL;
  const intervalMs = opts?.intervalMs ?? UPDATE_CHECK_INTERVAL_MS;
  const timeoutMs = opts?.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS;
  const platform = opts?.platform ?? process.platform;
  const getNow = ctx.now ?? (() => Date.now());
  const fetchImpl = opts?.fetch ?? ctx.fetch ?? globalThis.fetch;

  const cachePath = getUpdateCheckCachePath(ctx);
  const cached = readUpdateCheckCache(cachePath);
  const now = getNow();

  let settled = false;
  let cancelledByCaller = false;
  let resolvedLatest: string | undefined = cached?.latestVersion;
  let fetchController: AbortController | undefined;

  if (cached && now - cached.lastCheckedAt < intervalMs) {
    logDebug(
      ctx,
      'update-check',
      `cache hit (age=${Math.max(0, now - cached.lastCheckedAt)}ms, latest=${cached.latestVersion ?? 'none'})`
    );
    settled = true;
  } else {
    logDebug(
      ctx,
      'update-check',
      `fetching latest version for ${packageName} from ${registryBaseUrl}`
    );
    fetchController = new AbortController();
    void fetchLatestNpmVersion(packageName, registryBaseUrl, fetchImpl, timeoutMs, fetchController)
      .then(latestVersion => {
        if (cancelledByCaller && !latestVersion) {
          return;
        }
        const checkedAt = getNow();
        const onDisk = !latestVersion ? readUpdateCheckCache(cachePath) : null;
        const mergedLatest = latestVersion ?? onDisk?.latestVersion ?? cached?.latestVersion;
        const mergedCheckedAt =
          onDisk && onDisk.lastCheckedAt > checkedAt ? onDisk.lastCheckedAt : checkedAt;
        writeUpdateCheckCache(cachePath, {
          lastCheckedAt: mergedCheckedAt,
          ...(mergedLatest ? { latestVersion: mergedLatest } : {}),
        });
        logDebug(
          ctx,
          'update-check',
          latestVersion ? `latest=${latestVersion}` : 'check completed with no version'
        );
        resolvedLatest = mergedLatest;
        settled = true;
      })
      .catch(() => {
        settled = true;
      });
  }

  return {
    abort(): void {
      cancelledByCaller = true;
      fetchController?.abort();
    },
    async finishAndNotify(): Promise<void> {
      if (!shouldCheckForUpdates(ctx)) {
        cancelledByCaller = true;
        fetchController?.abort();
        return;
      }
      // Allow any already-resolved microtasks to settle without blocking fast commands on network I/O
      await Promise.resolve();
      if (!settled) {
        cancelledByCaller = true;
        fetchController?.abort();
        if (!cached?.latestVersion) {
          return;
        }
      }
      const latestVersion = resolvedLatest;
      if (!latestVersion || !isNewerVersion(latestVersion, currentVersion)) {
        return;
      }
      const method = detectInstallMethod({ override: ctx.installMethod, env: ctx.env });
      const upgradeCommand = getUpgradeCommand(method, packageName, repo, platform);
      writeStderr(
        ctx,
        formatUpdateNotice({
          currentVersion,
          latestVersion,
          upgradeCommand,
          useColor: ctx.stderrIsTTY,
        })
      );
    },
  };
}
