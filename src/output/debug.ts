import type { FetchLike } from '../client/runway.js';
import type { CliContext } from '../context.js';
import { formatCauseSummary, redactUrlCredentials } from './errors.js';

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
]);

export function redactText(text: string, knownSecrets: string[] = []): string {
  let out = text;

  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  // Redact URL credentials (scheme://user:pass@host), Bearer tokens, and common Runway key prefixes
  out = redactUrlCredentials(out);
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  out = out.replace(/\bkey_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');

  return out;
}

export function redactHeaders(
  headers: Headers | Record<string, string> | [string, string][] | undefined,
  knownSecrets: string[] = []
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) {
    return result;
  }

  const normalized = new Headers(headers);
  normalized.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      SENSITIVE_HEADER_NAMES.has(lower) ||
      lower.includes('secret') ||
      lower.includes('token') ||
      lower.includes('api-key')
    ) {
      result[lower] = '[REDACTED]';
    } else {
      result[lower] = redactText(value, knownSecrets);
    }
  });

  return result;
}

export function logDebug(
  ctx: Pick<CliContext, 'debug' | 'stderr'>,
  scope: string,
  message: string,
  knownSecrets: string[] = []
): void {
  if (!ctx.debug) {
    return;
  }
  const safeMsg = redactText(message, knownSecrets);
  ctx.stderr.write(`[debug] ${scope}: ${safeMsg}\n`);
}

const SENSITIVE_QUERY_PARAM_RE =
  /^(sig|signature|token|key|secret|auth|credential|sas|se|sp|sv|sr|x-amz-|x-goog-)/i;

export function redactUrlForDebug(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.search) {
      return redactUrlCredentials(rawUrl);
    }
    if (!parsed.pathname.startsWith('/v1/')) {
      return `${parsed.origin}${parsed.pathname}?[REDACTED]`;
    }
    const redactedParams: string[] = [];
    parsed.searchParams.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (
        SENSITIVE_QUERY_PARAM_RE.test(lower) ||
        lower.includes('secret') ||
        lower.includes('token') ||
        lower.includes('signature') ||
        lower.includes('key')
      ) {
        redactedParams.push(`${encodeURIComponent(key)}=[REDACTED]`);
      } else {
        redactedParams.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
      }
    });
    return `${parsed.origin}${parsed.pathname}?${redactedParams.join('&')}`;
  } catch {
    const qIdx = rawUrl.indexOf('?');
    return qIdx >= 0 ? `${rawUrl.slice(0, qIdx)}?[REDACTED]` : rawUrl;
  }
}

export function createDebugFetch(
  baseFetch: FetchLike,
  ctx: Pick<CliContext, 'debug' | 'stderr' | 'now'>,
  knownSecrets: string[] = []
): FetchLike {
  if (!ctx.debug) {
    return baseFetch;
  }

  const getNow = ctx.now ?? (() => Date.now());

  return async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const safeUrl = redactUrlForDebug(urlStr);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const rawHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const safeHeaders = redactHeaders(
      rawHeaders as Headers | Record<string, string> | undefined,
      knownSecrets
    );

    logDebug(
      ctx,
      'http',
      `-> ${method} ${safeUrl} headers=${JSON.stringify(safeHeaders)}`,
      knownSecrets
    );

    const start = getNow();
    try {
      const response = await baseFetch(input, init);
      const elapsed = Math.max(0, getNow() - start);
      const etag = response.headers.get('etag');
      const etagPart = etag ? ` etag=${etag}` : '';
      logDebug(
        ctx,
        'http',
        `<- ${response.status} ${method} ${safeUrl} (${elapsed}ms)${etagPart}`,
        knownSecrets
      );
      return response;
    } catch (err) {
      const elapsed = Math.max(0, getNow() - start);
      const msg = err instanceof Error ? err.message : String(err);
      const cause = formatCauseSummary(err);
      const detail = cause && !msg.includes(cause) ? `${msg} (${cause})` : msg;
      logDebug(
        ctx,
        'http',
        `!! ${method} ${safeUrl} failed after ${elapsed}ms: ${detail}`,
        knownSecrets
      );
      throw err;
    }
  };
}
