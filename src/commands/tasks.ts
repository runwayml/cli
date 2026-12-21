import type { Command } from 'commander';
import {
  APIError,
  type RunwayClient,
  TaskAbortedError,
  type TaskRetrieveResponse,
  TaskTimeoutError,
} from '../client/runway.js';
import type { ResolvedAuth } from '../config/auth.js';
import { type CliContext, CliExitError, isJsonMode } from '../context.js';
import { downloadTaskOutputs } from '../output/download.js';
import { formatConnectionErrorMessage } from '../output/errors.js';
import {
  createSpinner,
  formatTaskStatusLine,
  formatTaskSummary,
  writeJson,
  writeStderr,
  writeStdout,
} from '../output/format.js';
import { addSharedOptions, createAuthenticatedClient } from './common.js';

export function parseTimeoutSeconds(raw: string | undefined): number {
  const value = raw ?? '600';
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliExitError(
      `Invalid --timeout value "${value}". Expected a positive whole number of seconds.`
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new CliExitError(
      `Invalid --timeout value "${value}". Expected a positive whole number of seconds.`
    );
  }
  return parsed;
}

export function formatCliArg(value: string): string {
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveResumeProfile(ctx: CliContext, auth: ResolvedAuth): string | undefined {
  if (ctx.profile) {
    return ctx.profile;
  }
  if (auth.source === 'config' && auth.profileSource === 'env') {
    return auth.profile;
  }
  return undefined;
}

export async function waitForTaskAndHandleOutput(opts: {
  ctx: CliContext;
  client: RunwayClient;
  taskId: string;
  timeoutSeconds: number;
  outputPath?: string;
  profileName?: string;
  json?: boolean;
}): Promise<void> {
  const { ctx, client, taskId, timeoutSeconds, outputPath } = opts;
  if (outputPath !== undefined && outputPath.length === 0) {
    throw new CliExitError('--output path cannot be empty.', 1);
  }
  const json = opts.json ?? isJsonMode(ctx);
  const spinner = createSpinner(ctx, { json });
  spinner.start(`Waiting for task ${taskId}...`);

  const controller = new AbortController();
  const unregisterSigint = ctx.onSigint?.(() => {
    controller.abort();
  });

  const effectiveProfile = opts.profileName ?? ctx.profile;
  const profileFlag = effectiveProfile ? ` --profile ${formatCliArg(effectiveProfile)}` : '';
  const outputFlag = outputPath ? ` -o ${formatCliArg(outputPath)}` : '';
  let task: TaskRetrieveResponse;
  try {
    task = await client.pollTask(taskId, {
      timeoutMs: timeoutSeconds * 1000,
      pollIntervalMs: ctx.pollIntervalMs,
      jitterMs: ctx.jitterMs,
      signal: controller.signal,
      now: ctx.now,
      onProgress(update) {
        spinner.update(formatTaskStatusLine(update));
      },
    });
  } catch (err) {
    if (err instanceof TaskAbortedError) {
      const terminalStatus =
        err.lastTask &&
        (err.lastTask.status === 'SUCCEEDED' ||
          err.lastTask.status === 'FAILED' ||
          err.lastTask.status === 'CANCELLED')
          ? err.lastTask.status
          : undefined;
      const detachMessage = terminalStatus
        ? `Detached from task ${taskId} (task already ${terminalStatus.toLowerCase()}).`
        : err.lastTask
          ? `Detached from task ${taskId}. Task is still running on Runway.`
          : `Detached from task ${taskId} before status was fetched.`;
      spinner.warn(detachMessage);
      if (json) {
        writeJson(ctx, {
          id: taskId,
          ...(err.lastTask ? { status: err.lastTask.status } : {}),
          aborted: true,
        });
      }
      if (!ctx.quiet) {
        if (json) {
          writeStderr(ctx, detachMessage);
        }
        if (terminalStatus) {
          writeStderr(ctx, `  Inspect task:   runway tasks get ${taskId}${profileFlag}`);
        } else if (!err.lastTask) {
          writeStderr(ctx, `  Check status:   runway tasks get ${taskId}${profileFlag}`);
          writeStderr(
            ctx,
            `  Resume waiting: runway tasks wait ${taskId}${outputFlag}${profileFlag}`
          );
          writeStderr(ctx, `  Cancel/delete:  runway tasks cancel ${taskId}${profileFlag}`);
        } else {
          writeStderr(
            ctx,
            `  Check / resume: runway tasks wait ${taskId}${outputFlag}${profileFlag}`
          );
          writeStderr(ctx, `  Cancel task:    runway tasks cancel ${taskId}${profileFlag}`);
        }
      }
      throw new CliExitError('', 130, true);
    }
    if (err instanceof TaskTimeoutError) {
      const terminalStatus =
        err.lastTask &&
        (err.lastTask.status === 'SUCCEEDED' ||
          err.lastTask.status === 'FAILED' ||
          err.lastTask.status === 'CANCELLED')
          ? err.lastTask.status
          : undefined;
      spinner.fail(err.message);
      if (json) {
        writeJson(ctx, {
          id: taskId,
          ...(err.lastTask ? { status: err.lastTask.status } : {}),
          timedOut: true,
        });
      }
      if (!ctx.quiet) {
        if (json) {
          writeStderr(ctx, err.message);
        }
        if (terminalStatus) {
          writeStderr(ctx, `  Inspect task:   runway tasks get ${taskId}${profileFlag}`);
        } else {
          writeStderr(
            ctx,
            `  Resume waiting: runway tasks wait ${taskId}${outputFlag}${profileFlag}`
          );
          writeStderr(ctx, `  Cancel task:    runway tasks cancel ${taskId}${profileFlag}`);
        }
      }
      throw new CliExitError('', 4, true);
    }
    spinner.stop();
    if (json) {
      const { message: errorMessage, hint } = formatConnectionErrorMessage(err, ctx.env);
      writeJson(ctx, { id: taskId, error: errorMessage, ...(hint ? { hint } : {}) });
      if (!ctx.quiet) {
        writeStderr(ctx, `Error: ${errorMessage}`);
        if (hint) {
          writeStderr(ctx, hint);
        }
        const isNotFound = err instanceof APIError && err.status === 404;
        if (!isNotFound) {
          writeStderr(ctx, `  Check status:   runway tasks get ${taskId}${profileFlag}`);
          writeStderr(
            ctx,
            `  Resume waiting: runway tasks wait ${taskId}${outputFlag}${profileFlag}`
          );
          writeStderr(ctx, `  Cancel/delete:  runway tasks cancel ${taskId}${profileFlag}`);
        }
      }
      throw new CliExitError('', 1, true);
    }
    throw err;
  } finally {
    unregisterSigint?.();
  }

  if (task.status === 'FAILED' || task.status === 'CANCELLED') {
    spinner.fail(`Task ${task.id} ${task.status.toLowerCase()}.`);
    if (json) {
      writeJson(ctx, task);
    } else {
      writeStdout(ctx, formatTaskSummary(task));
    }
    throw new CliExitError('', 1, true);
  }

  let localFiles: string[] | undefined;
  if (task.status === 'SUCCEEDED' && outputPath && task.output.length > 0) {
    spinner.update(`Downloading ${task.output.length} output file(s)...`);
    const downloadController = new AbortController();
    let userAbortedDownload = false;
    const unregisterDownloadSigint = ctx.onSigint?.(() => {
      userAbortedDownload = true;
      downloadController.abort();
    });
    try {
      localFiles = await downloadTaskOutputs(
        task.output,
        outputPath,
        (url, dest) => client.downloadFile(url, dest, { signal: downloadController.signal }),
        { onFirstError: () => downloadController.abort() }
      );
    } catch (err) {
      if (userAbortedDownload) {
        spinner.warn('Download interrupted.');
        if (json) {
          writeJson(ctx, { ...task, downloadAborted: true });
        }
        if (!ctx.quiet) {
          if (json) {
            writeStderr(ctx, 'Download interrupted.');
          }
          writeStderr(
            ctx,
            `  Retry download: runway tasks wait ${task.id}${outputFlag}${profileFlag}`
          );
        }
        throw new CliExitError('', 130, true);
      }
      const { message: downloadError, hint } = formatConnectionErrorMessage(err, ctx.env);
      spinner.fail(`Task ${task.id} succeeded, but downloading outputs failed.`);
      if (json) {
        writeJson(ctx, { ...task, downloadError, ...(hint ? { hint } : {}) });
      }
      if (!ctx.quiet) {
        writeStderr(ctx, `Error: Task ${task.id} succeeded, but download failed: ${downloadError}`);
        if (hint) {
          writeStderr(ctx, hint);
        }
        writeStderr(
          ctx,
          `  Retry download: runway tasks wait ${task.id}${outputFlag}${profileFlag}`
        );
      } else if (!json) {
        writeStderr(ctx, `Error: Task ${task.id} succeeded, but download failed: ${downloadError}`);
        if (hint) {
          writeStderr(ctx, hint);
        }
      }
      throw new CliExitError('', 1, true);
    } finally {
      unregisterDownloadSigint?.();
    }
  }

  spinner.succeed(`Task ${task.id} succeeded.`);

  if (json) {
    writeJson(ctx, localFiles ? { ...task, localFiles } : task);
  } else {
    writeStdout(ctx, formatTaskSummary(task, localFiles));
  }
}

export function registerTasksCommands(program: Command, ctx: CliContext): void {
  const tasks = program
    .command('tasks')
    .description('Inspect, wait for, or cancel Runway generation tasks');

  addSharedOptions(
    tasks.command('get <id>').description('Fetch the current status and details of a task')
  ).action(async (id: string) => {
    const { client } = createAuthenticatedClient(ctx);
    const task = await client.retrieveTask(id);
    if (isJsonMode(ctx)) {
      writeJson(ctx, task);
    } else {
      writeStdout(ctx, formatTaskSummary(task));
    }
  });

  addSharedOptions(
    tasks
      .command('wait <id>')
      .description('Poll a task until completion and optionally download outputs')
      .option('-o, --output <path>', 'Download outputs to a file or directory')
      .option('--timeout <seconds>', 'Maximum wait time in seconds', '600')
  ).action(async (id: string, opts: { output?: string; timeout?: string }) => {
    const timeoutSeconds = parseTimeoutSeconds(opts.timeout);
    const { client, auth } = createAuthenticatedClient(ctx);
    await waitForTaskAndHandleOutput({
      ctx,
      client,
      taskId: id,
      timeoutSeconds,
      outputPath: opts.output,
      profileName: resolveResumeProfile(ctx, auth),
    });
  });

  addSharedOptions(
    tasks
      .command('cancel <id>')
      .description('Cancel a running/pending task or delete a completed task')
  ).action(async (id: string) => {
    const { client } = createAuthenticatedClient(ctx);
    await client.cancelTask(id);
    if (isJsonMode(ctx)) {
      writeJson(ctx, { id, cancelled: true });
    } else {
      writeStdout(ctx, `Cancelled task ${id}.`);
    }
  });
}
