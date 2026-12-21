import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import type { JsonSchema, PublicModelCatalogResponse } from '../src/catalog/types.js';
import type { FetchLike } from '../src/client/runway.js';
import realSchemasRaw from './fixtures/realSchemas.json' with { type: 'json' };

export const realSchemas = realSchemasRaw as Record<string, JsonSchema>;

export function createTempDir(prefix = 'runway-cli-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export class MemoryWritable extends Writable {
  chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    callback();
  }

  toString(): string {
    return this.chunks.join('');
  }
}

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  searchParams: URLSearchParams;
  headers: Record<string, string>;
  bodyText: string;
  bodyJson?: unknown;
}

export type MockRouteHandler = (req: RecordedRequest) => Promise<Response> | Response;

export function jsonResponse(
  body: unknown,
  init?: { status?: number; headers?: Record<string, string> }
): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
}

export function createMockFetch(handler: MockRouteHandler): {
  fetch: FetchLike;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];

  const mockFetch: FetchLike = async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(urlStr);
    const headersObj: Record<string, string> = {};
    const rawHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    rawHeaders.forEach((value, key) => {
      headersObj[key.toLowerCase()] = value;
    });

    let bodyText = '';
    if (typeof init?.body === 'string') {
      bodyText = init.body;
    } else if (init?.body instanceof Uint8Array || Buffer.isBuffer(init?.body)) {
      bodyText = Buffer.from(init.body).toString('utf8');
    } else if (init?.body && typeof (init.body as FormData).entries === 'function') {
      bodyText = '[FormData]';
    }

    let bodyJson: unknown;
    if (bodyText && (bodyText.startsWith('{') || bodyText.startsWith('['))) {
      try {
        bodyJson = JSON.parse(bodyText);
      } catch {
        // ignore
      }
    }

    const recorded: RecordedRequest = {
      method: (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase(),
      url: urlStr,
      path: parsed.pathname,
      searchParams: parsed.searchParams,
      headers: headersObj,
      bodyText,
      bodyJson,
    };
    requests.push(recorded);
    return handler(recorded);
  };

  return { fetch: mockFetch, requests };
}

export function buildFixtureCatalog(): PublicModelCatalogResponse {
  return {
    schemaVersion: 1,
    models: [
      {
        id: 'gen4_image',
        name: 'Gen-4 Image',
        medium: 'image',
        entries: [
          {
            path: '/v1/text_to_image',
            requestName: 'gen4_image',
            state: 'available',
            price: { unit: 'credits_per_image', credits: 5 },
            inputSchema: realSchemas['text_to_image::gen4_image'],
          },
        ],
      },
      {
        id: 'gen4.5',
        name: 'Gen-4.5',
        medium: 'video',
        entries: [
          {
            path: '/v1/text_to_video',
            requestName: 'gen4.5',
            state: 'available',
            price: { unit: 'credits_per_second', credits: 12 },
            inputSchema: realSchemas['text_to_video::gen4.5'],
          },
          {
            path: '/v1/image_to_video',
            requestName: 'gen4.5',
            state: 'available',
            price: { unit: 'credits_per_second', credits: 12 },
            inputSchema: realSchemas['image_to_video::gen4.5'],
          },
        ],
      },
      {
        id: 'seedance2_5',
        name: 'Seedance 2.5',
        medium: 'video',
        entries: [
          {
            path: '/v1/image_to_video',
            requestName: 'seedance2_5',
            state: 'available',
            price: { unit: 'credits_per_second', credits: 10 },
            inputSchema: realSchemas['image_to_video::seedance2_5'],
          },
        ],
      },
      {
        id: 'klingO3_4k',
        name: 'Kling O3 4K',
        medium: 'video',
        entries: [
          {
            path: '/v1/image_to_video',
            requestName: 'klingO3_4k',
            state: 'available',
            price: { unit: 'credits_per_second', credits: 20 },
            inputSchema: realSchemas['image_to_video::klingO3_4k'],
          },
        ],
      },
      {
        id: 'wan3',
        name: 'Wan 3',
        medium: 'video',
        entries: [
          {
            path: '/v1/image_to_video',
            requestName: 'wan3',
            state: 'available',
            price: { unit: 'credits_per_second', credits: 8 },
            inputSchema: realSchemas['image_to_video::wan3'],
          },
        ],
      },
      {
        id: 'act_two',
        name: 'Act-Two',
        medium: 'video',
        entries: [
          {
            path: '/v1/character_performance',
            requestName: 'act_two',
            state: 'available',
            price: { unit: 'credits_per_second', credits: 5 },
            inputSchema: realSchemas['character_performance::act_two'],
          },
        ],
      },
      {
        id: 'eleven_voice_dubbing',
        name: 'ElevenLabs Voice Dubbing',
        medium: 'audio',
        entries: [
          {
            path: '/v1/voice_dubbing',
            requestName: 'eleven_voice_dubbing',
            state: 'available',
            price: { unit: 'credits_per_input_second', credits: 2 },
            inputSchema: realSchemas['voice_dubbing::eleven_voice_dubbing'],
          },
        ],
      },
      {
        id: 'gated_model',
        name: 'Gated Model',
        medium: 'video',
        entries: [
          {
            path: '/v1/text_to_video',
            requestName: 'gated_model',
            state: 'gated',
            reason: 'Disabled by your workspace administrator.',
            reasonCode: 'admin_disabled',
          },
        ],
      },
    ],
    ungroupedEntries: [
      {
        path: '/v1/text_to_video',
        requestName: 'secret_codename_unreleased',
        state: 'available',
      },
    ],
  };
}
