import os from 'node:os';
import path from 'node:path';

export interface PathOptions {
  configDir?: string;
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
}

export function getConfigDir(opts?: PathOptions): string {
  if (opts?.configDir) {
    return opts.configDir;
  }
  const env = opts?.env ?? process.env;
  if (env.RUNWAY_CONFIG_DIR) {
    return env.RUNWAY_CONFIG_DIR;
  }
  const xdgConfig = env.XDG_CONFIG_HOME;
  if (xdgConfig) {
    return path.join(xdgConfig, 'runway');
  }
  return path.join(os.homedir(), '.config', 'runway');
}

export function getConfigFilePath(opts?: PathOptions): string {
  return path.join(getConfigDir(opts), 'config.json');
}

export function getCacheDir(opts?: PathOptions): string {
  if (opts?.cacheDir) {
    return opts.cacheDir;
  }
  const env = opts?.env ?? process.env;
  if (env.RUNWAY_CACHE_DIR) {
    return env.RUNWAY_CACHE_DIR;
  }
  const xdgCache = env.XDG_CACHE_HOME;
  if (xdgCache) {
    return path.join(xdgCache, 'runway-cli');
  }
  return path.join(os.homedir(), '.cache', 'runway-cli');
}
