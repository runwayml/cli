import { Command } from 'commander';
import { APIError } from './client/runway.js';
import { registerAuthCommands } from './commands/auth.js';
import { addSharedOptions } from './commands/common.js';
import { registerGenerateCommand } from './commands/generate.js';
import { registerModelsCommands } from './commands/models.js';
import { registerTasksCommands } from './commands/tasks.js';
import {
  applyRuntimeOptions,
  assertNonEmptyProfile,
  type CliContext,
  CliExitError,
  createDefaultContext,
} from './context.js';
import {
  formatCauseSummary,
  formatConnectionErrorMessage,
  formatStorageXmlError,
  getProxyHint,
  isConnectionError,
  redactUrlCredentials,
} from './output/errors.js';
import { writeStderr } from './output/format.js';
import {
  startUpdateCheck,
  type UpdateCheckHandle,
  type UpdateCheckOptions,
} from './updateCheck.js';
import { CLI_VERSION } from './version.js';

export { CLI_VERSION };

export interface RunCliOptions extends Partial<CliContext> {
  updateCheck?: UpdateCheckOptions;
}

export function createProgram(
  ctxOverrides?: Partial<CliContext>,
  onCommandReady?: (ctx: CliContext) => void
): {
  program: Command;
  ctx: CliContext;
} {
  const ctx = createDefaultContext(ctxOverrides);
  const program = new Command();

  addSharedOptions(
    program
      .name('runway')
      .description('Schema-driven CLI for the Runway Public API')
      .version(CLI_VERSION)
      .enablePositionalOptions()
      .configureOutput({
        writeOut: str => {
          ctx.stdout.write(str);
        },
        writeErr: str => {
          ctx.stderr.write(str);
        },
      })
  );

  program.hook('preAction', (thisCommand, actionCommand) => {
    const rootOpts = thisCommand.opts<{
      format?: string;
      json?: boolean;
      quiet?: boolean;
      debug?: boolean;
      profile?: string;
    }>();
    assertNonEmptyProfile(rootOpts.profile);
    applyRuntimeOptions(ctx, rootOpts);

    if (actionCommand.name() !== 'generate') {
      const cmdOpts = actionCommand.opts<{
        format?: string;
        json?: boolean;
        quiet?: boolean;
        debug?: boolean;
        profile?: string;
      }>();
      assertNonEmptyProfile(cmdOpts.profile);
      applyRuntimeOptions(ctx, cmdOpts);
      onCommandReady?.(ctx);
    }
  });

  registerAuthCommands(program, ctx);
  registerModelsCommands(program, ctx);
  registerGenerateCommand(program, ctx, () => onCommandReady?.(ctx));
  registerTasksCommands(program, ctx);

  return { program, ctx };
}

function formatApiIssue(issue: unknown): string | undefined {
  if (typeof issue === 'string' && issue.trim()) {
    return issue.trim();
  }
  if (!issue || typeof issue !== 'object') {
    return undefined;
  }
  const rec = issue as { path?: unknown; message?: unknown };
  const message =
    typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : undefined;
  let pathStr = '';
  if (Array.isArray(rec.path) && rec.path.length > 0) {
    pathStr = rec.path.map(String).join('.');
  } else if (typeof rec.path === 'string' && rec.path.trim()) {
    pathStr = rec.path.trim();
  }
  if (pathStr && message) {
    return `${pathStr}: ${message}`;
  }
  return message ?? (pathStr || undefined);
}

export function formatCliError(err: unknown, env?: NodeJS.ProcessEnv): string {
  if (err instanceof APIError) {
    const status = err.status ? ` (HTTP ${err.status})` : '';
    const errBody = err.error && typeof err.error === 'object' ? err.error : undefined;
    const bodyErr =
      errBody && 'error' in errBody ? String((errBody as { error: unknown }).error) : undefined;
    const rawCandidate = redactUrlCredentials(bodyErr ?? err.message);
    const rawMsg = formatStorageXmlError(rawCandidate) ?? rawCandidate;
    const cause = !err.status ? formatCauseSummary(err) : undefined;
    const detail = cause && !rawMsg.includes(cause) ? `${rawMsg} (${cause})` : rawMsg;
    let base = `API error${status}: ${detail}`;
    if (errBody && 'issues' in errBody && Array.isArray((errBody as { issues: unknown }).issues)) {
      const formatted = (errBody as { issues: unknown[] }).issues
        .map(formatApiIssue)
        .filter((line): line is string => Boolean(line));
      if (formatted.length > 0) {
        base = `${base}\n${formatted.map(line => `  - ${line}`).join('\n')}`;
      }
    }
    const hint = isConnectionError(err) ? getProxyHint(env) : undefined;
    return hint ? `${base}\n${hint}` : base;
  }
  if (err instanceof Error) {
    const storageXml = formatStorageXmlError(err.message);
    if (storageXml) {
      return storageXml;
    }
    const { message, hint } = formatConnectionErrorMessage(err, env);
    return hint ? `${message}\n${hint}` : message;
  }
  return String(err);
}

export async function runCli(argv: string[], ctxOverrides?: RunCliOptions): Promise<number> {
  let updateHandle: UpdateCheckHandle | undefined;
  const { updateCheck: updateCheckOpts, ...restCtx } = ctxOverrides ?? {};

  const { program, ctx } = createProgram(restCtx, readyCtx => {
    if (!updateHandle) {
      updateHandle = startUpdateCheck(readyCtx, updateCheckOpts);
    }
  });
  program.exitOverride();

  try {
    await program.parseAsync(argv, { from: 'user' });
    await updateHandle?.finishAndNotify();
    return 0;
  } catch (err) {
    updateHandle?.abort();
    if (err instanceof CliExitError) {
      if (!err.alreadyPrinted && err.message) {
        writeStderr(ctx, `Error: ${err.message}`);
      }
      return err.exitCode;
    }

    // Commander's exitOverride throws CommanderError on --help / --version / usage errors
    if (
      err &&
      typeof err === 'object' &&
      'exitCode' in err &&
      typeof (err as { exitCode: unknown }).exitCode === 'number'
    ) {
      return (err as { exitCode: number }).exitCode;
    }

    writeStderr(ctx, `Error: ${formatCliError(err, ctx.env)}`);
    return 1;
  }
}
