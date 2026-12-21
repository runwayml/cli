import fs from 'node:fs';
import path from 'node:path';
import { getConfigFilePath, type PathOptions } from './paths.js';

export const DEFAULT_BASE_URL = 'https://api.dev.runwayml.com';
export const DEFAULT_RUNWAY_VERSION = '2024-11-06';
export const DEFAULT_PROFILE_NAME = 'default';

const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface ProfileConfig {
  apiKey: string;
  baseURL?: string;
  runwayVersion?: string;
}

export interface StoredConfig {
  currentProfile: string;
  profiles: Record<string, ProfileConfig>;
}

export type AuthSource = 'flag' | 'env' | 'config' | 'none';
export type ProfileSource = 'flag' | 'env' | 'config' | 'default';

export interface ResolvedAuth {
  apiKey: string | undefined;
  source: AuthSource;
  profile: string;
  profileSource: ProfileSource;
  profileExists: boolean;
  baseURL: string;
  runwayVersion: string;
  configPath: string;
}

export interface ResolveAuthOptions extends PathOptions {
  apiKey?: string;
  baseURL?: string;
  runwayVersion?: string;
  profile?: string;
}

export function validateProfileName(name: string): string {
  const trimmed = name.trim();
  if (!PROFILE_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid profile name "${name}". Use 1-64 alphanumeric characters, dots, underscores, or hyphens (starting with an alphanumeric character).`
    );
  }
  return trimmed;
}

function createEmptyConfig(): StoredConfig {
  return {
    currentProfile: DEFAULT_PROFILE_NAME,
    profiles: {},
  };
}

function sanitizeProfileConfig(raw: unknown): ProfileConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const apiKey =
    typeof obj.apiKey === 'string' && obj.apiKey.trim() ? obj.apiKey.trim() : undefined;
  if (!apiKey) {
    return undefined;
  }
  const profile: ProfileConfig = { apiKey };
  if (typeof obj.baseURL === 'string' && obj.baseURL.trim()) {
    profile.baseURL = obj.baseURL.trim();
  }
  if (typeof obj.runwayVersion === 'string' && obj.runwayVersion.trim()) {
    profile.runwayVersion = obj.runwayVersion.trim();
  }
  return profile;
}

export function readStoredConfig(opts?: PathOptions): StoredConfig {
  const configPath = getConfigFilePath(opts);
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return createEmptyConfig();
    }
    const obj = parsed as Record<string, unknown>;
    const profiles: Record<string, ProfileConfig> = {};
    if (obj.profiles && typeof obj.profiles === 'object' && !Array.isArray(obj.profiles)) {
      for (const [name, entry] of Object.entries(obj.profiles as Record<string, unknown>)) {
        const clean = sanitizeProfileConfig(entry);
        if (clean && PROFILE_NAME_RE.test(name)) {
          profiles[name] = clean;
        }
      }
    }

    const currentProfile =
      typeof obj.currentProfile === 'string' &&
      obj.currentProfile.trim() &&
      PROFILE_NAME_RE.test(obj.currentProfile.trim())
        ? obj.currentProfile.trim()
        : DEFAULT_PROFILE_NAME;

    return {
      currentProfile,
      profiles,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return createEmptyConfig();
    }
    throw new Error(
      `Failed to read config file at ${configPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function writeStoredConfig(config: StoredConfig, opts?: PathOptions): string {
  const configPath = getConfigFilePath(opts);
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const profiles: Record<string, ProfileConfig> = {};
  for (const [name, entry] of Object.entries(config.profiles)) {
    const cleanName = validateProfileName(name);
    const cleanEntry = sanitizeProfileConfig(entry);
    if (cleanEntry) {
      profiles[cleanName] = cleanEntry;
    }
  }

  const clean: StoredConfig = {
    currentProfile: validateProfileName(config.currentProfile || DEFAULT_PROFILE_NAME),
    profiles,
  };

  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(clean, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, configPath);
  fs.chmodSync(configPath, 0o600);
  return configPath;
}

export function saveProfileConfig(
  profileName: string,
  profile: ProfileConfig,
  opts?: PathOptions & { setCurrent?: boolean }
): { configPath: string; currentProfile: string } {
  const name = validateProfileName(profileName);
  const existing = readStoredConfig(opts);
  const hasExistingProfiles = Object.keys(existing.profiles).length > 0;
  const currentProfile =
    opts?.setCurrent || !hasExistingProfiles || !existing.profiles[existing.currentProfile]
      ? name
      : existing.currentProfile;

  const next: StoredConfig = {
    currentProfile,
    profiles: {
      ...existing.profiles,
      [name]: {
        apiKey: profile.apiKey.trim(),
        ...(profile.baseURL?.trim() ? { baseURL: profile.baseURL.trim() } : {}),
        ...(profile.runwayVersion?.trim() ? { runwayVersion: profile.runwayVersion.trim() } : {}),
      },
    },
  };

  const configPath = writeStoredConfig(next, opts);
  return { configPath, currentProfile };
}

export function setCurrentProfile(
  profileName: string,
  opts?: PathOptions
): { configPath: string; profile: ProfileConfig } {
  const name = validateProfileName(profileName);
  const existing = readStoredConfig(opts);
  const target = existing.profiles[name];
  if (!target) {
    const available = Object.keys(existing.profiles).sort();
    const hint =
      available.length > 0
        ? ` Available profiles: ${available.join(', ')}.`
        : ' No profiles configured yet. Run `runway auth login` first.';
    throw new Error(`Profile "${name}" does not exist.${hint}`);
  }

  const configPath = writeStoredConfig(
    {
      currentProfile: name,
      profiles: existing.profiles,
    },
    opts
  );
  return { configPath, profile: target };
}

export function removeStoredProfile(
  profileName: string,
  opts?: PathOptions
): { removed: boolean; currentProfile?: string } {
  const name = validateProfileName(profileName);
  const configPath = getConfigFilePath(opts);
  if (!fs.existsSync(configPath)) {
    return { removed: false };
  }

  const existing = readStoredConfig(opts);
  if (!existing.profiles[name]) {
    return { removed: false, currentProfile: existing.currentProfile };
  }

  const remaining = { ...existing.profiles };
  delete remaining[name];
  const remainingNames = Object.keys(remaining).sort();

  if (remainingNames.length === 0) {
    fs.rmSync(configPath, { force: true });
    return { removed: true };
  }

  const nextCurrent =
    existing.currentProfile === name
      ? remaining[DEFAULT_PROFILE_NAME]
        ? DEFAULT_PROFILE_NAME
        : remainingNames[0]!
      : existing.currentProfile;

  writeStoredConfig(
    {
      currentProfile: nextCurrent,
      profiles: remaining,
    },
    opts
  );
  return { removed: true, currentProfile: nextCurrent };
}

export function resolveProfileName(
  opts?: Pick<ResolveAuthOptions, 'profile' | 'env'>,
  stored?: StoredConfig
): { profile: string; profileSource: ProfileSource } {
  const env = opts?.env ?? process.env;
  if (opts?.profile?.trim()) {
    return { profile: validateProfileName(opts.profile), profileSource: 'flag' };
  }
  if (env.RUNWAY_PROFILE?.trim()) {
    return { profile: validateProfileName(env.RUNWAY_PROFILE), profileSource: 'env' };
  }
  if (stored?.currentProfile && stored.profiles[stored.currentProfile]) {
    return { profile: stored.currentProfile, profileSource: 'config' };
  }
  return { profile: DEFAULT_PROFILE_NAME, profileSource: 'default' };
}

export function resolveAuth(opts?: ResolveAuthOptions): ResolvedAuth {
  const env = opts?.env ?? process.env;
  const configPath = getConfigFilePath(opts);
  const stored = readStoredConfig(opts);
  const { profile, profileSource } = resolveProfileName(opts, stored);
  const storedProfile = stored.profiles[profile];

  let apiKey: string | undefined;
  let source: AuthSource = 'none';

  if (opts?.apiKey?.trim()) {
    apiKey = opts.apiKey.trim();
    source = 'flag';
  } else if (profileSource === 'flag') {
    if (storedProfile?.apiKey) {
      apiKey = storedProfile.apiKey;
      source = 'config';
    }
  } else if (env.RUNWAYML_API_SECRET?.trim()) {
    apiKey = env.RUNWAYML_API_SECRET.trim();
    source = 'env';
  } else if (storedProfile?.apiKey) {
    apiKey = storedProfile.apiKey;
    source = 'config';
  }

  const baseURL = (
    opts?.baseURL ||
    env.RUNWAYML_BASE_URL ||
    storedProfile?.baseURL ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');

  const runwayVersion =
    opts?.runwayVersion ||
    env.RUNWAYML_API_VERSION ||
    storedProfile?.runwayVersion ||
    DEFAULT_RUNWAY_VERSION;

  return {
    apiKey,
    source,
    profile,
    profileSource,
    profileExists: Boolean(storedProfile),
    baseURL,
    runwayVersion,
    configPath,
  };
}

export function requireAuth(opts?: ResolveAuthOptions): ResolvedAuth & { apiKey: string } {
  const resolved = resolveAuth(opts);
  if (!resolved.apiKey) {
    if (
      (resolved.profileSource === 'flag' || resolved.profileSource === 'env') &&
      !resolved.profileExists
    ) {
      throw new Error(
        `Profile "${resolved.profile}" not found. Run \`runway auth login --profile ${resolved.profile}\` or \`runway auth list\`.`
      );
    }
    throw new Error('No Runway API key found. Set RUNWAYML_API_SECRET or run `runway auth login`.');
  }
  return resolved as ResolvedAuth & { apiKey: string };
}

export function maskApiKey(key: string): string {
  if (key.length <= 8) {
    return '****';
  }
  const prefix = key.slice(0, 6);
  const suffix = key.slice(-4);
  return `${prefix}...${suffix}`;
}
