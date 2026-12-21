import fs from 'node:fs';
import path from 'node:path';

function extensionFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const ext = path.extname(parsed.pathname);
    if (/^\.[a-zA-Z0-9]{1,9}$/.test(ext)) {
      return ext;
    }
  } catch {
    // ignore malformed URL
  }
  return '';
}

function filenameFromUrl(url: string, index: number): string {
  try {
    const parsed = new URL(url);
    const base = path.basename(parsed.pathname);
    if (
      base &&
      base !== '/' &&
      base !== '.' &&
      base !== '..' &&
      !base.includes('/') &&
      !base.includes('\\') &&
      base.includes('.')
    ) {
      return base;
    }
  } catch {
    // ignore
  }
  const ext = extensionFromUrl(url) || '.bin';
  return `output-${index + 1}${ext}`;
}

export function resolveOutputPaths(urls: string[], outputSpec: string): string[] {
  if (urls.length === 0) {
    return [];
  }

  const endsWithSep = outputSpec.endsWith('/') || outputSpec.endsWith(path.sep);
  const treatAsDir =
    endsWithSep || (fs.existsSync(outputSpec) && fs.statSync(outputSpec).isDirectory());

  if (treatAsDir) {
    const used = new Set<string>();
    let dirListed = false;
    try {
      for (const existing of fs.readdirSync(outputSpec)) {
        used.add(existing.toLowerCase());
      }
      dirListed = true;
    } catch {
      // directory may not exist yet
    }
    const isTaken = (candidate: string): boolean =>
      used.has(candidate.toLowerCase()) ||
      (!dirListed && fs.existsSync(path.join(outputSpec, candidate)));
    return urls.map((url, idx) => {
      let name = filenameFromUrl(url, idx);
      if (isTaken(name)) {
        const ext = path.extname(name);
        const stem = path.basename(name, ext);
        let suffix = 1;
        let candidate = `${stem}-${suffix}${ext}`;
        while (isTaken(candidate)) {
          suffix++;
          candidate = `${stem}-${suffix}${ext}`;
        }
        name = candidate;
      }
      used.add(name.toLowerCase());
      return path.join(outputSpec, name);
    });
  }

  if (urls.length === 1) {
    return [outputSpec];
  }

  const ext = path.extname(outputSpec);
  const dir = path.dirname(outputSpec);
  const stem = ext ? path.basename(outputSpec, ext) : path.basename(outputSpec);
  return urls.map((url, idx) => {
    const finalExt = ext || extensionFromUrl(url);
    return path.join(dir, `${stem}-${idx + 1}${finalExt}`);
  });
}

export async function downloadTaskOutputs(
  urls: string[],
  outputSpec: string,
  downloadFile: (url: string, destPath: string) => Promise<void>,
  opts?: { onFirstError?: () => void }
): Promise<string[]> {
  const targets = resolveOutputPaths(urls, outputSpec);
  let firstError: unknown;
  let hasError = false;
  await Promise.allSettled(
    urls.map(async (url, i) => {
      try {
        await downloadFile(url, targets[i]!);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
          opts?.onFirstError?.();
        }
        throw err;
      }
    })
  );
  if (hasError) {
    throw firstError;
  }
  return targets;
}
