import { APIConnectionError, APIError } from '../client/runway.js';

const MAX_CAUSE_DEPTH = 10;

const PROXY_ENV_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;

const GENERIC_ERROR_MESSAGES = new Set(['connection error.', 'connection error', 'fetch failed']);

const CONNECTION_ERROR_CODE_PREFIXES = [
  'ECONN',
  'ENOTFOUND',
  'EAI_',
  'ETIMEDOUT',
  'EHOST',
  'ENET',
  'EPIPE',
  'UND_ERR_',
  'CERT_',
  'ERR_TLS_',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
];

export interface ExtractedCause {
  code?: string;
  message?: string;
}

export function redactUrlCredentials(text: string): string {
  return text.replace(/(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s]+)@/g, '$1[REDACTED]@');
}

function sanitizeErrorText(text: string): string {
  return redactUrlCredentials(text)
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\bkey_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
}

function isGenericMessage(msg: string | undefined): boolean {
  if (!msg) {
    return true;
  }
  return GENERIC_ERROR_MESSAGES.has(msg.trim().toLowerCase());
}

function extractNodeFields(value: unknown): { code?: string; message?: string } {
  if (!value || typeof value !== 'object') {
    return {};
  }
  const rec = value as { code?: unknown; message?: unknown };
  const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : undefined;
  const message =
    typeof rec.message === 'string' && rec.message.trim()
      ? sanitizeErrorText(rec.message.trim())
      : undefined;
  return { code, message };
}

function getNextCause(value: unknown): unknown {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const rec = value as { cause?: unknown; errors?: unknown };
  if (rec.cause !== undefined && rec.cause !== null) {
    return rec.cause;
  }
  if (Array.isArray(rec.errors) && rec.errors.length > 0) {
    return rec.errors[0];
  }
  return undefined;
}

/**
 * Walks an error's `cause` (and `AggregateError.errors`) chain with depth and cycle guards,
 * returning the deepest concrete error code/message beneath the top-level error.
 */
export function extractErrorCause(err: unknown): ExtractedCause | undefined {
  if (!err || typeof err !== 'object') {
    return undefined;
  }

  const seen = new Set<unknown>([err]);
  let current = getNextCause(err);
  let best: ExtractedCause | undefined;
  let depth = 0;

  while (current !== undefined && current !== null && depth < MAX_CAUSE_DEPTH) {
    if (typeof current === 'object') {
      if (seen.has(current)) {
        break;
      }
      seen.add(current);
      const { code, message } = extractNodeFields(current);
      if (code || (message && !isGenericMessage(message))) {
        best = {
          ...(code ? { code } : {}),
          ...(message && !isGenericMessage(message) ? { message } : {}),
        };
      } else if (!best && message) {
        best = { message };
      }
      current = getNextCause(current);
    } else if (typeof current === 'string' && current.trim()) {
      const sanitized = sanitizeErrorText(current.trim());
      if (!best || !isGenericMessage(sanitized)) {
        best = { message: sanitized };
      }
      break;
    } else {
      break;
    }
    depth++;
  }

  return best;
}

export function formatCauseSummary(err: unknown): string | undefined {
  const cause = extractErrorCause(err);
  if (!cause) {
    return undefined;
  }
  if (cause.code && cause.message) {
    return cause.message.includes(cause.code) ? cause.message : `${cause.code}: ${cause.message}`;
  }
  return cause.message ?? cause.code;
}

function hasConnectionErrorCode(code: string | undefined): boolean {
  if (!code) {
    return false;
  }
  return CONNECTION_ERROR_CODE_PREFIXES.some(prefix => code.startsWith(prefix));
}

export function isConnectionError(err: unknown): boolean {
  if (err instanceof APIConnectionError) {
    return true;
  }
  if (err instanceof APIError && err.status === undefined) {
    return true;
  }
  if (err instanceof Error) {
    if (err.message.trim().toLowerCase() === 'fetch failed') {
      return true;
    }
    const topCode = extractNodeFields(err).code;
    if (hasConnectionErrorCode(topCode)) {
      return true;
    }
  }
  const cause = extractErrorCause(err);
  return hasConnectionErrorCode(cause?.code);
}

export function detectProxyEnvVars(env: NodeJS.ProcessEnv = {}): string[] {
  const found: string[] = [];
  for (const name of PROXY_ENV_VARS) {
    const val = env[name];
    if (typeof val === 'string' && val.trim().length > 0) {
      found.push(name);
    }
  }
  return found;
}

export function getProxyHint(env: NodeJS.ProcessEnv = {}): string | undefined {
  const proxyVars = detectProxyEnvVars(env);
  if (proxyVars.length === 0) {
    return undefined;
  }
  const list = proxyVars.join(', ');
  const verb = proxyVars.length === 1 ? 'is' : 'are';
  if (env.NODE_USE_ENV_PROXY === '1') {
    return `Hint: ${list} ${verb} set and NODE_USE_ENV_PROXY=1 is enabled, but the connection still failed. Check your proxy configuration and network reachability.`;
  }
  return `Hint: ${list} ${verb} set, but Node.js fetch ignores proxy environment variables by default. Try running with NODE_USE_ENV_PROXY=1 (Node.js 24+ / 22.21+) or check your proxy configuration.`;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTagValue(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(xml);
  if (!match?.[1]) {
    return undefined;
  }
  const value = decodeXmlEntities(match[1].trim());
  return value.length > 0 ? value : undefined;
}

/**
 * Extracts a clean, human-readable message from S3/object-storage XML `<Error>`
 * payloads (e.g. `EntityTooSmall`, `EntityTooLarge`) without leaking raw XML,
 * `<RequestId>`, or `<HostId>`.
 */
export function formatStorageXmlError(text: string): string | undefined {
  const errorMatch = /<Error\b[^>]*>([\s\S]*?)<\/Error>/i.exec(text);
  if (!errorMatch?.[1]) {
    return undefined;
  }
  const inner = errorMatch[1];
  const code = extractXmlTagValue(inner, 'Code');
  const message = extractXmlTagValue(inner, 'Message');
  if (!code && !message) {
    return undefined;
  }

  const proposedSize = extractXmlTagValue(inner, 'ProposedSize');
  const minSize = extractXmlTagValue(inner, 'MinSizeAllowed');
  const maxSize = extractXmlTagValue(inner, 'MaxSizeAllowed');

  const sizeDetails: string[] = [];
  if (proposedSize) {
    sizeDetails.push(`file is ${proposedSize} bytes`);
  }
  if (minSize) {
    sizeDetails.push(`minimum is ${minSize} bytes`);
  }
  if (maxSize) {
    sizeDetails.push(`maximum is ${maxSize} bytes`);
  }

  const headline =
    code && message ? `${code}: ${message}` : (message ?? code ?? 'Storage upload error');
  const formatted = sizeDetails.length > 0 ? `${headline} (${sizeDetails.join(', ')})` : headline;
  return sanitizeErrorText(formatted);
}

export function formatConnectionErrorMessage(
  err: unknown,
  env?: NodeJS.ProcessEnv
): { message: string; cause?: string; hint?: string } {
  const rawMessage = sanitizeErrorText(err instanceof Error ? err.message : String(err));
  const cause = formatCauseSummary(err);
  const message = cause && !rawMessage.includes(cause) ? `${rawMessage} (${cause})` : rawMessage;
  const hint = isConnectionError(err) ? getProxyHint(env) : undefined;
  return {
    message,
    ...(cause ? { cause } : {}),
    ...(hint ? { hint } : {}),
  };
}
