import type { Command } from 'commander';
import { CatalogProvider } from '../catalog/provider.js';
import type { RunwayClient } from '../client/runway.js';
import { maskApiKey, type ResolvedAuth, requireAuth } from '../config/auth.js';
import type { CliContext } from '../context.js';
import { logDebug } from '../output/debug.js';
import { writeNotice } from '../output/format.js';

export function addSharedOptions(cmd: Command): Command {
  return cmd
    .option(
      '--format <format>',
      'Output format: text or json (default: text on TTY, json when piped)'
    )
    .option('--json', 'Output JSON (shorthand for --format json)')
    .option('-q, --quiet', 'Suppress spinners, progress, and notices on stderr')
    .option('--debug', 'Print verbose HTTP/cache diagnostics to stderr (secrets redacted)')
    .option(
      '--profile <name>',
      'Auth profile to use (overrides RUNWAYML_API_SECRET and RUNWAY_PROFILE)'
    );
}

export function createAuthenticatedClient(ctx: CliContext): {
  client: RunwayClient;
  auth: ResolvedAuth & { apiKey: string };
} {
  const auth = requireAuth({
    ...ctx.paths,
    env: ctx.env,
    profile: ctx.profile,
  });

  logDebug(
    ctx,
    'auth',
    `profile=${auth.profile} (${auth.profileSource}) source=${auth.source} baseURL=${auth.baseURL} version=${auth.runwayVersion} key=${maskApiKey(auth.apiKey)}`,
    [auth.apiKey]
  );

  const client = ctx.createClient({
    apiKey: auth.apiKey,
    baseURL: auth.baseURL,
    runwayVersion: auth.runwayVersion,
  });

  return { client, auth };
}

export function createCatalogProviderForContext(ctx: CliContext): {
  provider: CatalogProvider;
  client: RunwayClient;
  auth: ResolvedAuth & { apiKey: string };
} {
  const { client, auth } = createAuthenticatedClient(ctx);
  const provider = new CatalogProvider(client, {
    ...ctx.paths,
    env: ctx.env,
    now: ctx.now,
    debug: msg => logDebug(ctx, 'catalog', msg, [auth.apiKey]),
    onCacheWarning: msg => writeNotice(ctx, msg),
  });
  return { provider, client, auth };
}
