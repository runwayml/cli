import ora, { type Ora } from 'ora';
import pc from 'picocolors';
import type { PublicCatalogModelPrice } from '../catalog/types.js';
import type { TaskRetrieveResponse } from '../client/runway.js';
import { type CliContext, isJsonMode } from '../context.js';
import {
  extractValidPriceRates,
  formatCreditAmount,
  isPerItemBillingUnit,
} from '../schema/flagBuilder.js';

export function writeStdout(ctx: CliContext, text: string): void {
  ctx.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

export function writeStderr(ctx: CliContext, text: string): void {
  ctx.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
}

export function writeNotice(ctx: CliContext, text: string): void {
  if (ctx.quiet || isJsonMode(ctx)) {
    return;
  }
  writeStderr(ctx, text);
}

export function writeJson(ctx: CliContext, data: unknown): void {
  ctx.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Formats a URL as an OSC 8 clickable terminal hyperlink when writing to a TTY,
 * falling back to plain text when output is not a TTY.
 */
export function formatTerminalLink(
  url: string,
  opts?: { label?: string; isTTY?: boolean }
): string {
  const label = opts?.label ?? url;
  if (!opts?.isTTY) {
    return label === url ? url : `${label} (${url})`;
  }
  const styled = pc.cyan(pc.underline(label));
  return `\u001b]8;;${url}\u0007${styled}\u001b]8;;\u0007`;
}

export interface SpinnerHandle {
  start(text?: string): void;
  update(text: string): void;
  succeed(text?: string): void;
  fail(text?: string): void;
  warn(text?: string): void;
  stop(): void;
}

/**
 * Creates a spinner bound strictly to `stderr`. Suppressed automatically in JSON mode
 * or `-q/--quiet` mode, and degrades to concise stderr lines when `stderr` is not a TTY.
 */
export function createSpinner(
  ctx: CliContext,
  opts?: { json?: boolean; initialText?: string }
): SpinnerHandle {
  const json = opts?.json ?? isJsonMode(ctx);
  const suppressed = json || ctx.quiet;
  const animated = !suppressed && ctx.stderrIsTTY;

  if (!animated) {
    return {
      start(text) {
        if (!suppressed && text) {
          writeStderr(ctx, text);
        }
      },
      update(_text) {
        // Avoid noisy progress spam on non-TTY stderr
      },
      succeed(text) {
        if (!suppressed && text) {
          writeStderr(ctx, text);
        }
      },
      fail(text) {
        if (!suppressed && text) {
          writeStderr(ctx, text);
        }
      },
      warn(text) {
        if (!suppressed && text) {
          writeStderr(ctx, text);
        }
      },
      stop() {},
    };
  }

  const spinner: Ora = ora({
    text: opts?.initialText,
    stream: ctx.stderr as NodeJS.WriteStream,
    isEnabled: true,
  });

  return {
    start(text) {
      spinner.start(text);
    },
    update(text) {
      spinner.text = text;
    },
    succeed(text) {
      spinner.succeed(text);
    },
    fail(text) {
      spinner.fail(text);
    },
    warn(text) {
      spinner.warn(text);
    },
    stop() {
      spinner.stop();
    },
  };
}

export function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, col) =>
    Math.max(h.length, ...rows.map(r => (r[col] ?? '').length))
  );

  const formatRow = (cols: string[]) =>
    cols
      .map((val, idx) => (idx === cols.length - 1 ? val : val.padEnd(widths[idx] ?? val.length)))
      .join('  ');

  const lines = [
    pc.bold(formatRow(headers)),
    widths.map(w => '-'.repeat(w)).join('  '),
    ...rows.map(formatRow),
  ];
  return lines.join('\n');
}

export function formatPrice(price: PublicCatalogModelPrice | null | undefined): string {
  if (!price || typeof price.credits !== 'number' || !Number.isFinite(price.credits)) {
    return '-';
  }
  const unitLabels: Record<string, string> = {
    credits_per_second: 'cr/s',
    credits_per_image: 'cr/img',
    credits_per_mesh: 'cr/mesh',
    credits_per_frame: 'cr/frame',
    credits_per_input_character: 'cr/char',
    credits_per_output_second: 'cr/out-s',
    credits_per_input_second: 'cr/in-s',
  };
  const label = unitLabels[price.unit] ?? price.unit;
  const suffix =
    price.unitsPerCharge && price.unitsPerCharge > 1 ? ` (per ${price.unitsPerCharge})` : '';
  const validRates = extractValidPriceRates(price);

  let core: string;
  if (validRates.length > 0) {
    const minRate = Math.min(...validRates.map(r => r.credits));
    const maxRate = Math.max(...validRates.map(r => r.credits));
    core =
      minRate !== maxRate
        ? `${formatCreditAmount(minRate)}-${formatCreditAmount(maxRate)} ${label}${suffix}`
        : `${formatCreditAmount(minRate)} ${label}${suffix}`;
  } else if (
    isPerItemBillingUnit(price.unit) &&
    typeof price.defaultCredits === 'number' &&
    Number.isFinite(price.defaultCredits) &&
    price.defaultCredits !== price.credits
  ) {
    core = `${formatCreditAmount(price.defaultCredits)} ${label}${suffix} (base ${formatCreditAmount(price.credits)})`;
  } else {
    core = `${formatCreditAmount(price.credits)} ${label}${suffix}`;
  }

  if (
    typeof price.minimumCredits === 'number' &&
    Number.isFinite(price.minimumCredits) &&
    price.minimumCredits > 0
  ) {
    core += ` (min ${formatCreditAmount(price.minimumCredits)})`;
  }
  return core;
}

export function formatTaskStatusLine(task: TaskRetrieveResponse): string {
  switch (task.status) {
    case 'PENDING':
      return `Task ${task.id}: PENDING`;
    case 'THROTTLED':
      return `Task ${task.id}: THROTTLED (queued)`;
    case 'RUNNING': {
      const pct = typeof task.progress === 'number' ? ` (${Math.round(task.progress * 100)}%)` : '';
      return `Task ${task.id}: RUNNING${pct}`;
    }
    case 'SUCCEEDED':
      return `Task ${task.id}: SUCCEEDED`;
    case 'FAILED':
      return `Task ${task.id}: FAILED`;
    case 'CANCELLED':
      return `Task ${task.id}: CANCELLED`;
  }
}

export function formatTaskSummary(task: TaskRetrieveResponse, localFiles?: string[]): string {
  const lines: string[] = [];
  lines.push(`Task ID:  ${task.id}`);
  lines.push(`Status:   ${task.status}`);
  if (task.createdAt) {
    lines.push(`Created:  ${task.createdAt}`);
  }

  if (task.status === 'RUNNING') {
    if (typeof task.progress === 'number') {
      lines.push(`Progress: ${Math.round(task.progress * 100)}%`);
    }
    if (task.estimatedCost) {
      lines.push(`Est Cost: ${task.estimatedCost.credits} credits`);
    }
  } else if (task.status === 'PENDING' || task.status === 'THROTTLED') {
    if (task.estimatedCost) {
      lines.push(`Est Cost: ${task.estimatedCost.credits} credits`);
    }
  } else if (task.status === 'SUCCEEDED') {
    if (task.cost) {
      lines.push(`Cost:     ${task.cost.credits} credits`);
    }
    if (localFiles && localFiles.length > 0) {
      // The outputs are on disk, so the long signed URLs would only be noise
      lines.push('Saved:');
      for (const file of localFiles) {
        lines.push(`  - ${file}`);
      }
    } else if (task.output.length > 0) {
      lines.push('Outputs:');
      for (const url of task.output) {
        lines.push(`  - ${url}`);
      }
    }
  } else if (task.status === 'FAILED') {
    if (task.failureCode) {
      lines.push(`Code:     ${task.failureCode}`);
    }
    if (task.failure) {
      lines.push(`Failure:  ${task.failure}`);
    }
    if (task.cost) {
      lines.push(`Cost:     ${task.cost.credits} credits`);
    }
  } else if (task.status === 'CANCELLED') {
    if (task.cost) {
      lines.push(`Cost:     ${task.cost.credits} credits`);
    }
  }

  return lines.join('\n');
}
