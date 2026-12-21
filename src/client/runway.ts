import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import RunwayML, { APIConnectionError, APIError, toFile } from '@runwayml/sdk';
import type { OrganizationRetrieveResponse } from '@runwayml/sdk/resources/organization';
import type { TaskRetrieveResponse } from '@runwayml/sdk/resources/tasks';

export type { OrganizationRetrieveResponse, TaskRetrieveResponse };
export { APIConnectionError, APIError };

export type FetchLike = typeof fetch;

export interface RunwayClientOptions {
  apiKey: string;
  baseURL?: string;
  runwayVersion?: string;
  fetch?: FetchLike;
  maxRetries?: number;
  timeout?: number;
}

export type GetWithResponseResult<T> =
  | { status: 304; etag?: string }
  | { status: 200; data: T; etag?: string };

export interface GenerateTaskResponse {
  id: string;
  estimatedCost?: { credits: number };
  [key: string]: unknown;
}

export interface PollTaskOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  jitterMs?: number;
  maxTransientErrors?: number;
  onProgress?: (task: TaskRetrieveResponse) => void;
  signal?: AbortSignal;
  now?: () => number;
}

export interface DownloadFileOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

function isAdtsAacHeader(buf: Buffer, bytesRead: number): boolean {
  if (
    bytesRead < 7 ||
    buf[0] !== 0xff ||
    (buf[1]! & 0xf6) !== 0xf0 ||
    ((buf[2]! >> 2) & 0x0f) > 12
  ) {
    return false;
  }
  const headerSize = (buf[1]! & 0x01) === 0 ? 9 : 7;
  const frameLength = ((buf[3]! & 0x03) << 11) | (buf[4]! << 3) | ((buf[5]! >> 5) & 0x07);
  return frameLength >= headerSize;
}

export function detectMediaExtensionFromMagicBytes(filePath: string): string | undefined {
  const buf = Buffer.alloc(64);
  let bytesRead = 0;
  let id3PayloadIsAdtsAac = false;
  const fd = fs.openSync(filePath, 'r');
  try {
    bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (
      bytesRead >= 10 &&
      buf[0] === 0x49 &&
      buf[1] === 0x44 &&
      buf[2] === 0x33 &&
      (buf[6]! & 0x80) === 0 &&
      (buf[7]! & 0x80) === 0 &&
      (buf[8]! & 0x80) === 0 &&
      (buf[9]! & 0x80) === 0
    ) {
      const tagSize =
        ((buf[6]! & 0x7f) << 21) |
        ((buf[7]! & 0x7f) << 14) |
        ((buf[8]! & 0x7f) << 7) |
        (buf[9]! & 0x7f);
      const hasFooter = (buf[5]! & 0x10) !== 0;
      const payloadOffset = 10 + tagSize + (hasFooter ? 10 : 0);
      const payloadBuf = Buffer.alloc(7);
      const payloadRead = fs.readSync(fd, payloadBuf, 0, payloadBuf.length, payloadOffset);
      id3PayloadIsAdtsAac = isAdtsAacHeader(payloadBuf, payloadRead);
    }
  } finally {
    fs.closeSync(fd);
  }

  if (bytesRead < 3) {
    return undefined;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytesRead >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return '.png';
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg';
  }

  // GIF: GIF87a / GIF89a
  if (bytesRead >= 6) {
    const gifHeader = buf.subarray(0, 6).toString('ascii');
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
      return '.gif';
    }
  }

  // RIFF container: WebP or WAV
  if (bytesRead >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    const riffType = buf.subarray(8, 12).toString('ascii');
    if (riffType === 'WEBP') {
      return '.webp';
    }
    if (riffType === 'WAVE') {
      return '.wav';
    }
  }

  // ISO BMFF (ftyp at offset 4): MP4 / MOV / M4A
  if (bytesRead >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const majorBrand = buf.subarray(8, 12).toString('ascii');
    if (majorBrand === 'qt  ') {
      return '.mov';
    }
    if (majorBrand === 'M4A ' || majorBrand === 'M4B ' || majorBrand === 'M4P ') {
      return '.m4a';
    }
    return '.mp4';
  }

  // EBML (WebM / Matroska): 1A 45 DF A3
  if (bytesRead >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const headerAscii = buf.subarray(0, bytesRead).toString('latin1');
    if (headerAscii.includes('matroska')) {
      return '.mkv';
    }
    return '.webm';
  }

  // OGG: OggS
  if (bytesRead >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return '.ogg';
  }

  // FLAC: fLaC
  if (bytesRead >= 4 && buf.subarray(0, 4).toString('ascii') === 'fLaC') {
    return '.flac';
  }

  // ID3v2-tagged audio: distinguish ID3v2-tagged raw ADTS AAC from MP3
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') {
    return id3PayloadIsAdtsAac ? '.aac' : '.mp3';
  }
  if (
    buf[0] === 0xff &&
    (buf[1]! & 0xe0) === 0xe0 &&
    (buf[1]! & 0x18) !== 0x08 &&
    (buf[1]! & 0x06) !== 0x00
  ) {
    return '.mp3';
  }

  // Raw ADTS AAC: 12-bit syncword 0xFFF, layer bits 00, valid sampling frequency index (0-12), valid frame length
  if (isAdtsAacHeader(buf, bytesRead)) {
    return '.aac';
  }

  return undefined;
}

function formatTimeoutDuration(timeoutMs: number): string {
  const seconds = timeoutMs / 1000;
  if (Number.isInteger(seconds)) {
    return `${seconds}s`;
  }
  if (seconds >= 1) {
    return `${Number(seconds.toFixed(2))}s`;
  }
  return `${Number(seconds.toFixed(3))}s`;
}

export class TaskTimeoutError extends Error {
  readonly taskId: string;
  readonly timeoutMs: number;
  readonly lastTask?: TaskRetrieveResponse;

  constructor(taskId: string, timeoutMs: number, lastTask?: TaskRetrieveResponse) {
    super(`Timed out after ${formatTimeoutDuration(timeoutMs)} waiting for task ${taskId}.`);
    this.name = 'TaskTimeoutError';
    this.taskId = taskId;
    this.timeoutMs = timeoutMs;
    this.lastTask = lastTask;
  }
}

export class TaskAbortedError extends Error {
  readonly taskId: string;
  readonly lastTask?: TaskRetrieveResponse;

  constructor(taskId: string, lastTask?: TaskRetrieveResponse) {
    super(`Interrupted while waiting for task ${taskId}.`);
    this.name = 'TaskAbortedError';
    this.taskId = taskId;
    this.lastTask = lastTask;
  }
}

export interface RunwayClient {
  readonly sdk: RunwayML;
  readonly apiKey: string;
  readonly baseURL: string;
  readonly runwayVersion: string;
  get<T>(
    endpointPath: string,
    opts?: { query?: Record<string, string | undefined>; headers?: Record<string, string> }
  ): Promise<T>;
  getWithResponse<T>(
    endpointPath: string,
    opts?: { query?: Record<string, string | undefined>; headers?: Record<string, string> }
  ): Promise<GetWithResponseResult<T>>;
  post<T>(
    endpointPath: string,
    body: unknown,
    opts?: { headers?: Record<string, string> }
  ): Promise<T>;
  delete(endpointPath: string, opts?: { headers?: Record<string, string> }): Promise<void>;
  uploadEphemeral(filePath: string): Promise<{ uri: string }>;
  retrieveTask(
    id: string,
    opts?: { signal?: AbortSignal; maxRetries?: number }
  ): Promise<TaskRetrieveResponse>;
  cancelTask(id: string): Promise<void>;
  retrieveOrganization(): Promise<OrganizationRetrieveResponse>;
  pollTask(id: string, opts?: PollTaskOptions): Promise<TaskRetrieveResponse>;
  downloadFile(url: string, destPath: string, opts?: DownloadFileOptions): Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 5500;
const DEFAULT_POLL_JITTER_MS = 1000;
const DEFAULT_TASK_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_TRANSIENT_POLL_ERRORS = 5;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;
const MAX_DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_SET_TIMEOUT_MS = 2_147_483_647;

function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.split('?')[0] ?? rawUrl;
  }
}

function isTransientPollError(err: unknown): boolean {
  if (err instanceof APIError) {
    return (
      err.status === undefined || err.status === 408 || err.status === 429 || err.status >= 500
    );
  }
  return err instanceof Error;
}

function isTerminalTaskStatus(status: TaskRetrieveResponse['status']): boolean {
  return status === 'SUCCEEDED' || status === 'FAILED' || status === 'CANCELLED';
}

export function createRunwayClient(options: RunwayClientOptions): RunwayClient {
  const sdk = new RunwayML({
    apiKey: options.apiKey,
    baseURL: options.baseURL,
    runwayVersion: options.runwayVersion,
    fetch: options.fetch,
    maxRetries: options.maxRetries,
    timeout: options.timeout,
  });

  const fetchImpl = options.fetch ?? globalThis.fetch;

  const client: RunwayClient = {
    sdk,
    apiKey: options.apiKey,
    baseURL: sdk.baseURL.replace(/\/+$/, ''),
    runwayVersion: sdk.runwayVersion,

    async get<T>(
      endpointPath: string,
      opts?: { query?: Record<string, string | undefined>; headers?: Record<string, string> }
    ) {
      return sdk.get<T>(endpointPath, {
        query: opts?.query,
        headers: opts?.headers,
      });
    },

    async getWithResponse<T>(
      endpointPath: string,
      opts?: { query?: Record<string, string | undefined>; headers?: Record<string, string> }
    ) {
      try {
        const { data, response } = await sdk
          .get<T>(endpointPath, {
            query: opts?.query,
            headers: opts?.headers,
          })
          .withResponse();
        const etag = response.headers.get('etag') ?? undefined;
        return { status: 200, data, etag };
      } catch (err) {
        if (err instanceof APIError && err.status === 304) {
          const etag = err.headers?.get('etag') ?? undefined;
          return { status: 304, etag };
        }
        throw err;
      }
    },

    async post<T>(
      endpointPath: string,
      body: unknown,
      opts?: { headers?: Record<string, string> }
    ) {
      return sdk.post<T>(endpointPath, {
        body,
        headers: opts?.headers,
      });
    },

    async delete(endpointPath, opts) {
      await sdk.delete<void>(endpointPath, {
        headers: opts?.headers,
      });
    },

    async uploadEphemeral(filePath) {
      const resolved = path.resolve(filePath);
      if (!fs.existsSync(resolved)) {
        throw new Error(`Media file not found: ${filePath}`);
      }
      if (path.extname(resolved) === '') {
        const detectedExt = detectMediaExtensionFromMagicBytes(resolved);
        if (!detectedExt) {
          throw new Error(
            `Cannot upload extensionless file "${filePath}": unrecognized media format. Add a file extension (e.g. .png, .jpg, .mp4, .mp3) or provide a supported media file.`
          );
        }
        const stream = fs.createReadStream(resolved);
        const uploadFile = await toFile(stream, `${path.basename(resolved)}${detectedExt}`);
        return sdk.uploads.createEphemeral({ file: uploadFile });
      }
      const stream = fs.createReadStream(resolved);
      return sdk.uploads.createEphemeral({ file: stream });
    },

    async retrieveTask(id, opts) {
      const reqOpts: { signal?: AbortSignal; maxRetries?: number } = {};
      if (opts?.signal) {
        reqOpts.signal = opts.signal;
      }
      if (opts?.maxRetries !== undefined) {
        reqOpts.maxRetries = opts.maxRetries;
      }
      return sdk.tasks.retrieve(id, Object.keys(reqOpts).length > 0 ? reqOpts : undefined);
    },

    async cancelTask(id) {
      await sdk.tasks.delete(id);
    },

    async retrieveOrganization() {
      return sdk.organization.retrieve();
    },

    async pollTask(id, opts) {
      const timeoutMs = opts?.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
      const pollIntervalMs = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
      const jitterMs = opts?.jitterMs ?? DEFAULT_POLL_JITTER_MS;
      const maxTransientErrors = opts?.maxTransientErrors ?? DEFAULT_MAX_TRANSIENT_POLL_ERRORS;
      const now = opts?.now ?? Date.now;
      const deadline = now() + timeoutMs;
      let lastTask: TaskRetrieveResponse | undefined;
      let consecutiveErrors = 0;

      while (true) {
        if (opts?.signal?.aborted) {
          throw new TaskAbortedError(id, lastTask);
        }

        const remainingBeforePoll = deadline - now();
        if (remainingBeforePoll <= 0) {
          throw new TaskTimeoutError(id, timeoutMs, lastTask);
        }

        const pollController = new AbortController();
        let pollTimedOut = false;
        const onPollAbort = () => pollController.abort();
        opts?.signal?.addEventListener('abort', onPollAbort, { once: true });
        const pollTimer =
          remainingBeforePoll <= MAX_SET_TIMEOUT_MS
            ? setTimeout(() => {
                pollTimedOut = true;
                pollController.abort();
              }, remainingBeforePoll)
            : undefined;
        if (
          pollTimer &&
          typeof pollTimer === 'object' &&
          'unref' in pollTimer &&
          typeof pollTimer.unref === 'function'
        ) {
          pollTimer.unref();
        }

        let task: TaskRetrieveResponse | undefined;
        try {
          task = await client.retrieveTask(id, { signal: pollController.signal, maxRetries: 0 });
          consecutiveErrors = 0;
        } catch (err) {
          if (opts?.signal?.aborted) {
            throw new TaskAbortedError(id, lastTask);
          }
          if (pollTimedOut || now() >= deadline) {
            throw new TaskTimeoutError(id, timeoutMs, lastTask);
          }
          consecutiveErrors++;
          if (!isTransientPollError(err) || consecutiveErrors > maxTransientErrors) {
            throw err;
          }
        } finally {
          if (pollTimer) {
            clearTimeout(pollTimer);
          }
          opts?.signal?.removeEventListener('abort', onPollAbort);
        }

        if (opts?.signal?.aborted) {
          throw new TaskAbortedError(id, task ?? lastTask);
        }

        if (task) {
          lastTask = task;
          opts?.onProgress?.(task);

          if (isTerminalTaskStatus(task.status)) {
            return task;
          }
        }

        if (pollTimedOut || now() >= deadline) {
          throw new TaskTimeoutError(id, timeoutMs, lastTask);
        }

        const remaining = deadline - now();
        if (remaining <= 0) {
          throw new TaskTimeoutError(id, timeoutMs, lastTask);
        }

        const jitter = jitterMs > 0 ? Math.floor((Math.random() * 2 - 1) * jitterMs) : 0;
        const waitMs = Math.max(0, Math.min(remaining, pollIntervalMs + jitter));

        try {
          await delay(waitMs, undefined, { signal: opts?.signal });
        } catch {
          throw new TaskAbortedError(id, lastTask);
        }
      }
    },

    async downloadFile(url, destPath, opts) {
      const safeUrl = sanitizeUrlForLog(url);
      const rawTimeoutMs = opts?.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
      const timeoutMs =
        rawTimeoutMs > 0 ? Math.min(rawTimeoutMs, MAX_DOWNLOAD_TIMEOUT_MS) : rawTimeoutMs;
      const controller = new AbortController();
      let timedOut = false;

      const onExternalAbort = () => controller.abort();
      if (opts?.signal) {
        if (opts.signal.aborted) {
          controller.abort();
        } else {
          opts.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, timeoutMs)
          : undefined;
      if (
        timer &&
        typeof timer === 'object' &&
        'unref' in timer &&
        typeof timer.unref === 'function'
      ) {
        timer.unref();
      }

      const dir = path.dirname(destPath);
      const tmpPath = path.join(dir, `.runway-download-${process.pid}-${crypto.randomUUID()}.tmp`);
      let tmpCreated = false;
      let writeStream: fs.WriteStream | undefined;
      let streamClosed = false;

      try {
        const response = await fetchImpl(url, { signal: controller.signal });
        if (!response.ok) {
          throw new Error(
            `Failed to download ${safeUrl}: HTTP ${response.status} ${response.statusText}`
          );
        }
        if (!response.body) {
          throw new Error(`Empty response body when downloading ${safeUrl}`);
        }
        fs.mkdirSync(dir, { recursive: true });
        writeStream = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
        writeStream.once('close', () => {
          streamClosed = true;
        });
        await new Promise<void>((resolve, reject) => {
          writeStream!.once('open', () => {
            tmpCreated = true;
            resolve();
          });
          writeStream!.once('error', reject);
        });
        const nodeStream = Readable.fromWeb(
          response.body as Parameters<typeof Readable.fromWeb>[0]
        );
        await pipeline(nodeStream, writeStream, { signal: controller.signal });
        fs.renameSync(tmpPath, destPath);
        tmpCreated = false;
      } catch (err) {
        if (writeStream && !streamClosed && !writeStream.closed) {
          const closed = new Promise<void>(resolve => {
            writeStream!.once('close', () => resolve());
          });
          writeStream.destroy();
          await closed;
        }
        if (timedOut) {
          throw new Error(
            `Timed out after ${formatTimeoutDuration(timeoutMs)} downloading ${safeUrl}`
          );
        }
        throw err;
      } finally {
        if (tmpCreated) {
          try {
            fs.rmSync(tmpPath, { force: true });
          } catch {
            // best-effort cleanup of temp download file
          }
        }
        if (timer) {
          clearTimeout(timer);
        }
        opts?.signal?.removeEventListener('abort', onExternalAbort);
      }
    },
  };

  return client;
}
