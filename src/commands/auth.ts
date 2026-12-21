import fs from 'node:fs';
import type { Command } from 'commander';
import { APIError } from '../client/runway.js';
import {
  DEFAULT_BASE_URL,
  DEFAULT_PROFILE_NAME,
  maskApiKey,
  readStoredConfig,
  removeStoredProfile,
  resolveAuth,
  resolveProfileName,
  saveProfileConfig,
  setCurrentProfile,
  validateProfileName,
} from '../config/auth.js';
import { type CliContext, CliExitError, isJsonMode } from '../context.js';
import { logDebug } from '../output/debug.js';
import { formatConnectionErrorMessage, isConnectionError } from '../output/errors.js';
import {
  createSpinner,
  formatTable,
  formatTerminalLink,
  writeJson,
  writeNotice,
  writeStderr,
  writeStdout,
} from '../output/format.js';
import { addSharedOptions } from './common.js';

const DEV_PORTAL_URL = 'https://dev.runwayml.com';

export interface SecretKeystrokeResult {
  buffer: string;
  echo: string;
  done: boolean;
  aborted: boolean;
}

/**
 * Processes a raw-mode stdin chunk for masked secret entry.
 * Handles single keystrokes, multi-character pastes, bracketed paste wrappers
 * (`\x1b[200~` / `\x1b[201~`), Backspace, Enter, Ctrl+C, and Ctrl+D.
 */
export function applySecretInputChunk(current: string, rawChunk: string): SecretKeystrokeResult {
  // Strip CSI escape sequences (e.g., bracketed paste markers, arrow keys)
  const cleaned = rawChunk.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  let buffer = current;
  let echo = '';

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    const code = ch.charCodeAt(0);

    if (ch === '\x03') {
      return { buffer, echo: `${echo}\n`, done: true, aborted: true };
    }
    if (ch === '\x04') {
      if (buffer.length === 0) {
        return { buffer, echo: `${echo}\n`, done: true, aborted: true };
      }
      return { buffer, echo: `${echo}\n`, done: true, aborted: false };
    }
    if (ch === '\r' || ch === '\n') {
      return { buffer, echo: `${echo}\n`, done: true, aborted: false };
    }
    if (ch === '\x7f' || ch === '\x08') {
      if (buffer.length > 0) {
        buffer = buffer.slice(0, -1);
        echo += '\b \b';
      }
      continue;
    }
    // Ignore other ASCII control characters (including bare ESC)
    if (code < 0x20) {
      continue;
    }
    buffer += ch;
    echo += '*';
  }

  return { buffer, echo, done: false, aborted: false };
}

async function readSecretFromStdin(ctx: CliContext): Promise<string> {
  if (ctx.readStdin) {
    return ctx.readStdin().trim();
  }
  if (ctx.stdinIsTTY) {
    throw new CliExitError(
      'Cannot use --api-key-stdin in an interactive terminal. Pipe the key via stdin (e.g. `printf "%s" "$KEY" | runway auth login --api-key-stdin`) or omit --api-key-stdin for a secure prompt.'
    );
  }
  return fs.readFileSync(0, 'utf8').trim();
}

async function promptForApiKey(ctx: CliContext): Promise<string> {
  const promptText = 'Enter Runway API key: ';
  if (ctx.promptSecret) {
    return (await ctx.promptSecret(promptText)).trim();
  }

  if (!ctx.stdinIsTTY) {
    throw new CliExitError(
      'Cannot prompt for an API key in a non-interactive terminal. Pass --api-key <key>, pipe a key with --api-key-stdin, or set RUNWAYML_API_SECRET.'
    );
  }

  writeStderr(
    ctx,
    `Create or view API keys at ${formatTerminalLink(DEV_PORTAL_URL, { isTTY: ctx.stderrIsTTY })}`
  );
  ctx.stderr.write(promptText);

  const stdin = process.stdin;
  const wasRaw = Boolean(stdin.isRaw);

  return new Promise((resolve, reject) => {
    let buffer = '';

    const cleanup = () => {
      stdin.off('data', onData);
      if (stdin.isTTY) {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
    };

    const onData = (chunk: Buffer | string) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      const next = applySecretInputChunk(buffer, text);
      buffer = next.buffer;
      if (next.echo) {
        ctx.stderr.write(next.echo);
      }
      if (next.done) {
        cleanup();
        if (next.aborted) {
          reject(new CliExitError('Aborted.', 130));
        } else {
          resolve(buffer.trim());
        }
      }
    };

    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function verifyApiKey(
  ctx: CliContext,
  apiKey: string,
  baseURL?: string,
  runwayVersion?: string
): Promise<{ creditBalance?: number }> {
  const client = ctx.createClient({ apiKey, baseURL, runwayVersion });
  const org = await client.retrieveOrganization();
  return { creditBalance: org.creditBalance };
}

export function registerAuthCommands(program: Command, ctx: CliContext): void {
  const auth = program.command('auth').description('Manage Runway API authentication and profiles');

  addSharedOptions(
    auth
      .command('login')
      .description('Verify and save a Runway API key to a local profile')
      .option('--api-key <key>', 'Runway API secret (otherwise prompted interactively)')
      .option('--api-key-stdin', 'Read Runway API secret from standard input')
      .option('--base-url <url>', 'Optional custom API base URL')
  ).action(async (opts: { apiKey?: string; apiKeyStdin?: boolean; baseUrl?: string }) => {
    if (opts.apiKey && opts.apiKeyStdin) {
      throw new CliExitError('Cannot specify both --api-key and --api-key-stdin.');
    }

    const pathOpts = { ...ctx.paths, env: ctx.env };
    const existing = readStoredConfig(pathOpts);
    const { profile: resolvedProfile } = resolveProfileName(
      { profile: ctx.profile, env: ctx.env },
      existing
    );
    const targetProfile = validateProfileName(resolvedProfile);

    let apiKey = opts.apiKey?.trim();
    if (opts.apiKeyStdin) {
      apiKey = await readSecretFromStdin(ctx);
    } else if (!apiKey) {
      apiKey = await promptForApiKey(ctx);
    }

    if (!apiKey) {
      throw new CliExitError('API key cannot be empty.');
    }

    const existingProfile = existing.profiles[targetProfile];
    const baseURL = (
      opts.baseUrl?.trim() ||
      ctx.env.RUNWAYML_BASE_URL ||
      existingProfile?.baseURL ||
      DEFAULT_BASE_URL
    ).replace(/\/+$/, '');

    const json = isJsonMode(ctx);
    const spinner = createSpinner(ctx, { json });
    spinner.start(`Verifying API key for profile "${targetProfile}"...`);

    let orgInfo: { creditBalance?: number };
    try {
      orgInfo = await verifyApiKey(ctx, apiKey, baseURL, existingProfile?.runwayVersion);
    } catch (err) {
      spinner.fail('Authentication failed.');
      if (err instanceof APIError && err.status === 401) {
        throw new CliExitError('Invalid Runway API key (401 Unauthorized).');
      }
      const { message, hint } = formatConnectionErrorMessage(err, ctx.env);
      const detail = hint
        ? `Failed to verify API key: ${message}\n${hint}`
        : `Failed to verify API key: ${message}`;
      throw new CliExitError(detail);
    }

    const envBaseURL = ctx.env.RUNWAYML_BASE_URL?.trim().replace(/\/+$/, '');
    const nonDefaultEnvBaseURL =
      envBaseURL && envBaseURL !== DEFAULT_BASE_URL ? envBaseURL : undefined;
    const savedBaseURL = opts.baseUrl?.trim() || nonDefaultEnvBaseURL || existingProfile?.baseURL;
    const { configPath: savedPath, currentProfile } = saveProfileConfig(
      targetProfile,
      {
        apiKey,
        ...(savedBaseURL ? { baseURL: savedBaseURL } : {}),
        ...(existingProfile?.runwayVersion ? { runwayVersion: existingProfile.runwayVersion } : {}),
      },
      pathOpts
    );

    spinner.succeed('Authenticated.');

    const isActive = currentProfile === targetProfile;

    if (json) {
      writeJson(ctx, {
        authenticated: true,
        profile: targetProfile,
        active: isActive,
        currentProfile,
        maskedKey: maskApiKey(apiKey),
        baseURL,
        configPath: savedPath,
        ...(orgInfo.creditBalance !== undefined ? { creditBalance: orgInfo.creditBalance } : {}),
      });
    } else {
      writeStdout(
        ctx,
        `Saved API key (${maskApiKey(apiKey)}) to profile "${targetProfile}" in ${savedPath}`
      );
      if (nonDefaultEnvBaseURL && !opts.baseUrl?.trim()) {
        writeNotice(
          ctx,
          `Saved RUNWAYML_BASE_URL (${nonDefaultEnvBaseURL}) to profile "${targetProfile}".`
        );
      }
      if (orgInfo.creditBalance !== undefined) {
        writeStdout(ctx, `Credit balance: ${orgInfo.creditBalance}`);
      }
      if (!isActive) {
        writeNotice(
          ctx,
          `Active profile is still "${currentProfile}". Run \`runway auth use ${targetProfile}\` to switch.`
        );
      }
    }
  });

  addSharedOptions(
    auth.command('list').description('List configured authentication profiles')
  ).action(() => {
    const pathOpts = { ...ctx.paths, env: ctx.env };
    const stored = readStoredConfig(pathOpts);
    const { profile: activeProfile } = resolveProfileName(
      { profile: ctx.profile, env: ctx.env },
      stored
    );
    const names = Object.keys(stored.profiles).sort();
    const json = isJsonMode(ctx);

    const items = names.map(name => {
      const entry = stored.profiles[name]!;
      return {
        name,
        active: name === activeProfile,
        current: name === stored.currentProfile,
        maskedKey: maskApiKey(entry.apiKey),
        baseURL: (entry.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
      };
    });

    if (json) {
      writeJson(ctx, {
        currentProfile: stored.currentProfile,
        activeProfile,
        profiles: items,
      });
      return;
    }

    if (items.length === 0) {
      writeStdout(ctx, 'No profiles configured. Run `runway auth login` to add one.');
      return;
    }

    const rows = items.map(item => [
      item.active ? `* ${item.name}` : `  ${item.name}`,
      item.maskedKey,
      item.baseURL,
    ]);
    writeStdout(ctx, formatTable(['PROFILE', 'API KEY', 'BASE URL'], rows));
  });

  addSharedOptions(
    auth.command('use <profile>').description('Set the active authentication profile')
  ).action((profileName: string) => {
    const pathOpts = { ...ctx.paths, env: ctx.env };
    let updated: { configPath: string; profile: { apiKey: string; baseURL?: string } };
    try {
      updated = setCurrentProfile(profileName, pathOpts);
    } catch (err) {
      throw new CliExitError(err instanceof Error ? err.message : String(err));
    }

    const cleanName = validateProfileName(profileName);
    const baseURL = (updated.profile.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');

    if (isJsonMode(ctx)) {
      writeJson(ctx, {
        currentProfile: cleanName,
        maskedKey: maskApiKey(updated.profile.apiKey),
        baseURL,
        configPath: updated.configPath,
      });
    } else {
      writeStdout(
        ctx,
        `Active profile set to "${cleanName}" (${maskApiKey(updated.profile.apiKey)}, ${baseURL}).`
      );
      const overridingVars: string[] = [];
      if (ctx.env.RUNWAYML_API_SECRET?.trim()) {
        overridingVars.push('RUNWAYML_API_SECRET');
      }
      if (ctx.env.RUNWAY_PROFILE?.trim()) {
        overridingVars.push('RUNWAY_PROFILE');
      }
      if (overridingVars.length > 0) {
        writeNotice(
          ctx,
          `Note: ${overridingVars.join(' and ')} is set in your environment and will override the active profile until unset or --profile is passed.`
        );
      }
    }
  });

  addSharedOptions(
    auth
      .command('status')
      .description('Show current authentication status and organization credits')
  ).action(async () => {
    const resolved = resolveAuth({
      ...ctx.paths,
      env: ctx.env,
      profile: ctx.profile,
    });
    const json = isJsonMode(ctx);

    logDebug(
      ctx,
      'auth',
      `status profile=${resolved.profile} (${resolved.profileSource}) source=${resolved.source} baseURL=${resolved.baseURL}`,
      resolved.apiKey ? [resolved.apiKey] : []
    );

    if (!resolved.apiKey) {
      if (json) {
        writeJson(ctx, {
          configured: false,
          authenticated: false,
          profile: resolved.profile,
          profileSource: resolved.profileSource,
          source: 'none',
          baseURL: resolved.baseURL,
          configPath: resolved.configPath,
        });
      } else {
        writeStdout(ctx, `Profile:       ${resolved.profile} (${resolved.profileSource})`);
        writeStdout(ctx, 'Configured:    no');
        writeStdout(ctx, 'Authenticated: no');
        writeStdout(ctx, 'Run `runway auth login` or set RUNWAYML_API_SECRET.');
      }
      throw new CliExitError('', 1, true);
    }

    let creditBalance: number | undefined;
    let verificationError:
      | {
          errorType: 'unauthorized' | 'network' | 'api';
          statusCode?: number;
          message: string;
          cause?: string;
          hint?: string;
        }
      | undefined;
    try {
      const client = ctx.createClient({
        apiKey: resolved.apiKey,
        baseURL: resolved.baseURL,
        runwayVersion: resolved.runwayVersion,
      });
      const org = await client.retrieveOrganization();
      creditBalance = org.creditBalance;
    } catch (err) {
      if (err instanceof APIError && (err.status === 401 || err.status === 403)) {
        verificationError = {
          errorType: 'unauthorized',
          statusCode: err.status,
          message:
            err.status === 401
              ? 'Invalid or revoked Runway API key (HTTP 401).'
              : 'Runway API key lacks permission to access organization details (HTTP 403).',
        };
      } else if (isConnectionError(err)) {
        const formatted = formatConnectionErrorMessage(err, ctx.env);
        verificationError = {
          errorType: 'network',
          message: formatted.message,
          ...(formatted.cause ? { cause: formatted.cause } : {}),
          ...(formatted.hint ? { hint: formatted.hint } : {}),
        };
      } else {
        const formatted = formatConnectionErrorMessage(err, ctx.env);
        verificationError = {
          errorType: 'api',
          ...(err instanceof APIError && err.status !== undefined
            ? { statusCode: err.status }
            : {}),
          message: formatted.message,
        };
      }
    }

    const authenticated = !verificationError;

    if (json) {
      writeJson(ctx, {
        configured: true,
        authenticated,
        profile: resolved.profile,
        profileSource: resolved.profileSource,
        source: resolved.source,
        maskedKey: maskApiKey(resolved.apiKey),
        baseURL: resolved.baseURL,
        runwayVersion: resolved.runwayVersion,
        configPath: resolved.configPath,
        ...(creditBalance !== undefined ? { creditBalance } : {}),
        ...(verificationError
          ? {
              errorType: verificationError.errorType,
              ...(verificationError.statusCode !== undefined
                ? { statusCode: verificationError.statusCode }
                : {}),
              error: verificationError.message,
              ...(verificationError.cause ? { cause: verificationError.cause } : {}),
              ...(verificationError.hint ? { hint: verificationError.hint } : {}),
            }
          : {}),
      });
    } else {
      writeStdout(ctx, `Profile:       ${resolved.profile} (${resolved.profileSource})`);
      writeStdout(ctx, `Configured:    yes (${resolved.source})`);
      if (!verificationError) {
        writeStdout(ctx, 'Authenticated: yes (verified)');
      } else if (verificationError.errorType === 'unauthorized') {
        writeStdout(
          ctx,
          `Authenticated: no (invalid or revoked API key, HTTP ${verificationError.statusCode})`
        );
      } else if (verificationError.errorType === 'network') {
        writeStdout(ctx, 'Authenticated: unverified (API unreachable)');
      } else {
        const codeSuffix = verificationError.statusCode
          ? `, HTTP ${verificationError.statusCode}`
          : '';
        writeStdout(ctx, `Authenticated: no (verification failed${codeSuffix})`);
      }
      writeStdout(ctx, `API Key:       ${maskApiKey(resolved.apiKey)}`);
      writeStdout(ctx, `Base URL:      ${resolved.baseURL}`);
      writeStdout(ctx, `API Version:   ${resolved.runwayVersion}`);
      if (resolved.source === 'config') {
        writeStdout(ctx, `Config File:   ${resolved.configPath}`);
      }
      if (creditBalance !== undefined) {
        writeStdout(ctx, `Credits:       ${creditBalance}`);
      }
      if (verificationError) {
        writeStderr(ctx, `Error: ${verificationError.message}`);
        if (verificationError.hint) {
          writeStderr(ctx, verificationError.hint);
        }
      }
    }

    if (!authenticated) {
      throw new CliExitError('', 1, true);
    }
  });

  addSharedOptions(
    auth
      .command('logout')
      .description('Remove a stored Runway API key profile from local configuration')
  ).action(() => {
    const pathOpts = { ...ctx.paths, env: ctx.env };
    const stored = readStoredConfig(pathOpts);
    const { profile: resolvedProfile } = resolveProfileName(
      { profile: ctx.profile, env: ctx.env },
      stored
    );
    const targetProfile = resolvedProfile || DEFAULT_PROFILE_NAME;
    const { removed, currentProfile } = removeStoredProfile(targetProfile, pathOpts);
    const envSet = Boolean(ctx.env.RUNWAYML_API_SECRET?.trim());

    if (isJsonMode(ctx)) {
      writeJson(ctx, {
        loggedOut: true,
        profile: targetProfile,
        removedStoredKey: removed,
        ...(currentProfile ? { currentProfile } : {}),
        envVarStillSet: envSet,
      });
    } else {
      if (removed) {
        writeStdout(ctx, `Removed stored API key for profile "${targetProfile}".`);
        if (currentProfile && currentProfile !== targetProfile) {
          writeStdout(ctx, `Active profile is now "${currentProfile}".`);
        }
      } else {
        writeStdout(ctx, `No stored API key was found for profile "${targetProfile}".`);
      }
      if (envSet) {
        writeNotice(ctx, 'Note: RUNWAYML_API_SECRET is still set in your environment.');
      }
    }
  });
}
