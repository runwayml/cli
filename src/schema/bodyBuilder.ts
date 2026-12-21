import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { JsonSchema } from '../catalog/types.js';
import { detectMediaExtensionFromMagicBytes } from '../client/runway.js';
import { buildFlagLookup, camelToKebab, type FlagDefinition } from './flagBuilder.js';
import {
  type DiscriminatedObjectVariant,
  detectMediaType,
  type FieldDescriptor,
  flattenBranches,
  getSingleShorthandProperty,
  type MediaKind,
  type ScalarValue,
} from './introspect.js';

export class UnknownFlagError extends Error {
  readonly flagName: string;

  constructor(flagName: string) {
    super(`Unknown option: --${flagName}`);
    this.name = 'UnknownFlagError';
    this.flagName = flagName;
  }
}

export class FlagParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlagParseError';
  }
}

export interface LocalMediaLocation {
  path: Array<string | number>;
  localPath: string;
  mediaType: MediaKind;
}

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.tiff',
  '.tif',
  '.avif',
  '.heic',
  '.svg',
]);

const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.m4v',
  '.mpeg',
  '.mpg',
]);

const AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.flac',
  '.aac',
  '.opus',
  '.webm',
]);

const ALL_MEDIA_EXTENSIONS = new Set([
  ...IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
]);

export function isRemoteOrDataUri(value: string): boolean {
  return (
    value.startsWith('https://') ||
    value.startsWith('http://') ||
    value.startsWith('runway://') ||
    value.startsWith('data:')
  );
}

export function expandTilde(filePath: string): string {
  if (filePath === '~') {
    return os.homedir();
  }
  if (filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Determines whether a string supplied for a media URI field is a local file path
 * (rather than an https://, http://, runway://, or data: URI).
 */
export function isLocalMediaPath(value: string): boolean {
  if (!value || isRemoteOrDataUri(value)) {
    return false;
  }
  if (
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('/') ||
    value.startsWith('~/')
  ) {
    return true;
  }
  const expanded = expandTilde(value);
  if (fs.existsSync(expanded)) {
    return true;
  }
  const ext = path.extname(value).toLowerCase();
  return ALL_MEDIA_EXTENSIONS.has(ext);
}

function inferMediaTypeFromPath(filePath: string): MediaKind | undefined {
  const dataUriMatch = /^data:(image|video|audio)\//i.exec(filePath);
  if (dataUriMatch) {
    return dataUriMatch[1]!.toLowerCase() as MediaKind;
  }
  const cleanPath = isRemoteOrDataUri(filePath)
    ? (filePath.split(/[?#]/)[0] ?? filePath)
    : filePath;
  let ext = path.extname(cleanPath).toLowerCase();
  if (!ext && !isRemoteOrDataUri(filePath)) {
    const resolved = path.resolve(expandTilde(filePath));
    try {
      if (fs.statSync(resolved).isFile()) {
        ext = detectMediaExtensionFromMagicBytes(resolved) ?? '';
      }
    } catch {
      // Leave ext empty so callers fall back to normal missing-extension guidance
    }
  }
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  return undefined;
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function parseBooleanValue(raw: string, flagName: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  throw new FlagParseError(
    `Invalid boolean value "${raw}" for --${flagName}. Expected true or false.`
  );
}

const STRICT_DECIMAL_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

function parseNumericValue(raw: string, kind: 'integer' | 'number', flagName: string): number {
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_DECIMAL_RE.test(trimmed)) {
    throw new FlagParseError(`Invalid ${kind} value "${raw}" for --${flagName}.`);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw new FlagParseError(`Invalid ${kind} value "${raw}" for --${flagName}.`);
  }
  return num;
}

function splitPrefixAssignment(
  raw: string,
  allowedPrefixes: string[]
): { prefix: string; rest: string } | null {
  const eqIdx = raw.indexOf('=');
  if (eqIdx <= 0) {
    return null;
  }
  const prefix = raw.slice(0, eqIdx);
  if (!allowedPrefixes.includes(prefix)) {
    return null;
  }
  if (fs.existsSync(expandTilde(raw))) {
    return null;
  }
  return { prefix, rest: raw.slice(eqIdx + 1) };
}

function assertNotInvalidPositionPrefix(
  raw: string,
  allowedPositions: string[],
  flagName: string
): void {
  if (allowedPositions.length === 0 || isRemoteOrDataUri(raw)) {
    return;
  }
  const match = /^([a-zA-Z][a-zA-Z0-9_-]*)=(.+)$/.exec(raw);
  if (!match) {
    return;
  }
  const prefix = match[1]!;
  if (allowedPositions.includes(prefix)) {
    return;
  }
  if (fs.existsSync(expandTilde(raw))) {
    return;
  }
  throw new FlagParseError(
    `Invalid position "${prefix}" for --${flagName}. Allowed position(s): ${allowedPositions.join(', ')}.`
  );
}

function tryAppendJsonShorthand(raw: string, items: unknown[]): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) {
    return false;
  }
  const parsed = tryParseJson(trimmed);
  if (!parsed.ok) {
    return false;
  }
  if (Array.isArray(parsed.value)) {
    items.push(...parsed.value);
  } else {
    items.push(parsed.value);
  }
  return true;
}

function buildMediaItem(
  field: FieldDescriptor,
  uri: string,
  extra?: Record<string, string>
): Record<string, unknown> {
  return {
    ...(field.constFields ?? {}),
    uri,
    ...(extra ?? {}),
  };
}

function parseMediaOrArrayValues(
  rawValues: string[],
  field: FieldDescriptor,
  flagName: string
): unknown {
  const positions = field.positions ?? ['first', 'last'];

  // Single raw JSON value
  if (rawValues.length === 1) {
    const single = rawValues[0]!;
    const trimmed = single.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      const parsed = tryParseJson(trimmed);
      if (parsed.ok) {
        if (parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
          return [parsed.value];
        }
        return parsed.value;
      }
    }
    const split = splitPrefixAssignment(single, positions);
    if (!split) {
      if (field.positions && field.positions.length > 0) {
        assertNotInvalidPositionPrefix(single, field.positions, flagName);
      }
      // Plain single URI / path string
      return single;
    }
    return [buildMediaItem(field, split.rest, { position: split.prefix })];
  }

  // Multiple occurrences -> build array of objects
  const items: unknown[] = [];
  const usedPositions = new Set<string>();
  const pendingUnpositioned: Array<{ index: number; raw: string }> = [];
  for (const raw of rawValues) {
    const prevLen = items.length;
    if (tryAppendJsonShorthand(raw, items)) {
      for (let i = prevLen; i < items.length; i++) {
        const added = items[i];
        if (
          added &&
          typeof added === 'object' &&
          typeof (added as Record<string, unknown>).position === 'string'
        ) {
          usedPositions.add((added as Record<string, unknown>).position as string);
        }
      }
      continue;
    }
    const split = splitPrefixAssignment(raw, positions);
    if (split) {
      usedPositions.add(split.prefix);
      items.push(buildMediaItem(field, split.rest, { position: split.prefix }));
    } else {
      if (field.positions && field.positions.length > 0) {
        assertNotInvalidPositionPrefix(raw, field.positions, flagName);
      }
      const idx = items.length;
      items.push(buildMediaItem(field, raw));
      if (field.positionRequired) {
        pendingUnpositioned.push({ index: idx, raw });
      }
    }
  }
  if (field.positionRequired && pendingUnpositioned.length > 0) {
    const remainingPositions = positions.filter(p => !usedPositions.has(p));
    for (const entry of pendingUnpositioned) {
      const nextPos = remainingPositions.shift();
      if (!nextPos) {
        throw new FlagParseError(
          `Missing position for --${flagName} "${entry.raw}". Specify as <${positions.join('|')}>=<path|url>.`
        );
      }
      items[entry.index] = buildMediaItem(field, entry.raw, { position: nextPos });
    }
  }
  return items;
}

function parseMediaArrayValues(
  rawValues: string[],
  field: FieldDescriptor,
  flagName: string
): unknown[] {
  const items: unknown[] = [];
  const positions = field.positions ?? [];
  const hasTag = field.extraStringFields?.includes('tag') ?? false;

  for (const raw of rawValues) {
    if (tryAppendJsonShorthand(raw, items)) {
      continue;
    }

    if (field.mediaVariants && field.mediaVariants.length > 1) {
      items.push(parseMediaObjectValue(raw, field, flagName));
      continue;
    }

    if (positions.length > 0) {
      const posSplit = splitPrefixAssignment(raw, positions);
      if (posSplit) {
        items.push(buildMediaItem(field, posSplit.rest, { position: posSplit.prefix }));
        continue;
      }
      assertNotInvalidPositionPrefix(raw, positions, flagName);
    }

    // Optional `tag=uri` shorthand when field supports `tag` (e.g. referenceImages),
    // unless `raw` itself points to an existing local file containing `=`.
    // Split whenever the tag looks valid OR the RHS is clearly a media URI/path so
    // invalid tags (like `1hut=out/huts.png`) reach schema validation instead of
    // failing as "Local media file not found".
    if (hasTag) {
      const eqIdx = raw.indexOf('=');
      if (eqIdx > 0 && !isRemoteOrDataUri(raw) && !fs.existsSync(expandTilde(raw))) {
        const maybeTag = raw.slice(0, eqIdx);
        const maybeUri = raw.slice(eqIdx + 1);
        const isPathLikePrefix =
          maybeTag.includes('/') ||
          maybeTag.includes('\\') ||
          maybeTag.startsWith('.') ||
          maybeTag.startsWith('~');
        if (
          maybeUri.length > 0 &&
          !isPathLikePrefix &&
          (/^[a-zA-Z][a-zA-Z0-9_]*$/.test(maybeTag) ||
            isRemoteOrDataUri(maybeUri) ||
            isLocalMediaPath(maybeUri))
        ) {
          items.push(buildMediaItem(field, maybeUri, { tag: maybeTag }));
          continue;
        }
      }
    }

    items.push(buildMediaItem(field, raw));
  }
  return items;
}

function parseMediaObjectValue(raw: string, field: FieldDescriptor, flagName: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    const parsed = tryParseJson(trimmed);
    if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
      return parsed.value;
    }
    if (!fs.existsSync(expandTilde(raw))) {
      throw new FlagParseError(`Invalid JSON object for --${flagName}: ${raw}`);
    }
  }

  const variants = field.mediaVariants ?? [];
  const discriminatorValues = variants
    .map(v => v.discriminatorValue)
    .filter((v): v is string => typeof v === 'string');

  const split =
    discriminatorValues.length > 0 ? splitPrefixAssignment(raw, discriminatorValues) : null;
  if (split) {
    const variant = variants.find(v => v.discriminatorValue === split.prefix);
    return {
      ...(variant?.constFields ?? {}),
      uri: split.rest,
    };
  }

  if (variants.length === 1) {
    return {
      ...variants[0]!.constFields,
      uri: raw,
    };
  }

  const inferred = inferMediaTypeFromPath(raw);
  if (inferred) {
    const variant = variants.find(v => v.mediaType === inferred);
    if (variant) {
      return {
        ...variant.constFields,
        uri: raw,
      };
    }
  }

  const allowed = discriminatorValues.join('|') || 'type';
  throw new FlagParseError(
    `Could not determine media type for --${flagName} "${raw}". Specify as <${allowed}>=<path|url> or JSON.`
  );
}

function parseSingleScalarForChild(raw: string, child: FieldDescriptor, flagName: string): unknown {
  const syntheticDef: FlagDefinition = {
    flag: flagName,
    aliases: [],
    propertyPath: child.path,
    descriptor: child,
    repeatable: false,
    isDotPath: true,
  };
  return parseFieldValues([raw], syntheticDef);
}

function matchScalarChoice(
  raw: string,
  choices: ScalarValue[]
): { matched: boolean; value?: ScalarValue } {
  for (const choice of choices) {
    if (String(choice) === raw) {
      return { matched: true, value: choice };
    }
  }
  return { matched: false };
}

function parseDiscriminatedObjectValue(
  raw: string,
  field: FieldDescriptor,
  flagName: string
): Record<string, unknown> {
  const trimmed = raw.trim();
  const variants = field.objectVariants ?? [];
  const discKey = field.discriminatorKey ?? 'type';

  // 1. Raw JSON object
  if (trimmed.startsWith('{')) {
    const parsed = tryParseJson(trimmed);
    if (
      parsed.ok &&
      parsed.value &&
      typeof parsed.value === 'object' &&
      !Array.isArray(parsed.value)
    ) {
      return parsed.value as Record<string, unknown>;
    }
    throw new FlagParseError(`Invalid JSON object for --${flagName}: ${raw}`);
  }

  // 2. `<discriminator>=<value>` shorthand (e.g. `custom=voice_123` or `runway-preset=Maya`)
  const eqIdx = raw.indexOf('=');
  if (eqIdx > 0) {
    const prefix = raw.slice(0, eqIdx);
    const rest = raw.slice(eqIdx + 1);
    const variant = variants.find(v => v.discriminatorValue === prefix);
    if (variant) {
      const targetProp = getSingleShorthandProperty(variant);
      if (targetProp) {
        return {
          ...variant.constFields,
          [targetProp.name]: parseSingleScalarForChild(
            rest,
            targetProp,
            `${flagName}.${camelToKebab(targetProp.name)}`
          ),
        };
      }
      const nonConstChildren = variant.children.filter(c => !(c.name in variant.constFields));
      if (nonConstChildren.length === 0 && rest === '') {
        return { ...variant.constFields };
      }
      const neededFlags = variant.requiredKeys
        .map(k => `--${flagName}.${camelToKebab(k)}`)
        .join(', ');
      throw new FlagParseError(
        `Variant "${variant.discriminatorValue}" for --${flagName} requires multiple properties; use ${neededFlags || 'dot-path flags'} or pass JSON.`
      );
    }
  }

  // 3. Bare shorthand matching a variant's enum/const property unambiguously
  const bareMatches: Array<{
    variant: DiscriminatedObjectVariant;
    propName?: string;
    value?: ScalarValue;
  }> = [];
  const caseInsensitiveSuggestions: string[] = [];

  for (const variant of variants) {
    const prop = getSingleShorthandProperty(variant);
    if (prop) {
      const choices: ScalarValue[] =
        prop.enumValues ?? (prop.constValue !== undefined ? [prop.constValue] : []);
      if (choices.length > 0) {
        const hit = matchScalarChoice(raw, choices);
        if (hit.matched) {
          bareMatches.push({ variant, propName: prop.name, value: hit.value });
          continue;
        }
        const ciHit = choices.find(c => String(c).toLowerCase() === raw.toLowerCase());
        if (ciHit !== undefined) {
          caseInsensitiveSuggestions.push(String(ciHit));
        }
      }
    }
    if (variant.requiredKeys.length === 0 && raw === variant.discriminatorValue) {
      bareMatches.push({ variant });
    }
  }

  if (bareMatches.length === 1) {
    const match = bareMatches[0]!;
    return match.propName !== undefined
      ? { ...match.variant.constFields, [match.propName]: match.value }
      : { ...match.variant.constFields };
  }

  if (bareMatches.length > 1) {
    const matchedLabels = bareMatches.map(
      m => `${discKey}=${JSON.stringify(m.variant.discriminatorValue)}`
    );
    throw new FlagParseError(
      `Ambiguous value "${raw}" for --${flagName}: matches multiple variants (${matchedLabels.join(', ')}). Use <${discKey}>=<value>, dot-path flags (--${flagName}.${camelToKebab(discKey)}), or JSON.`
    );
  }

  const suggestion =
    caseInsensitiveSuggestions.length === 1
      ? ` Did you mean "${caseInsensitiveSuggestions[0]}"?`
      : '';
  const shorthandHints = variants
    .map(v => {
      const prop = getSingleShorthandProperty(v);
      return prop
        ? `${v.discriminatorValue}=<${camelToKebab(prop.name)}>`
        : v.requiredKeys.length === 0
          ? v.discriminatorValue
          : undefined;
    })
    .filter((s): s is string => Boolean(s));
  const dotHints = (field.children ?? [])
    .filter(c => c.name !== discKey)
    .slice(0, 4)
    .map(c => `--${flagName}.${camelToKebab(c.name)}`);

  const usageParts: string[] = [];
  if (shorthandHints.length > 0) {
    usageParts.push(shorthandHints.join(' or '));
  }
  if (dotHints.length > 0) {
    usageParts.push(`dot-path flags (${dotHints.join(', ')})`);
  }
  usageParts.push('a JSON object');

  throw new FlagParseError(
    `Invalid value "${raw}" for --${flagName}.${suggestion} Expected ${usageParts.join(', ')}.`
  );
}

function getNestedValue(target: Record<string, unknown>, pathSegments: string[]): unknown {
  let cursor: unknown = target;
  for (const seg of pathSegments) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) {
      return undefined;
    }
    const rec = cursor as Record<string, unknown>;
    if (!Object.hasOwn(rec, seg)) {
      return undefined;
    }
    cursor = rec[seg];
  }
  return cursor;
}

function variantAcceptsPropertyValue(
  variant: DiscriminatedObjectVariant,
  propName: string,
  value: unknown
): boolean {
  const propSchema = variant.schema.properties?.[propName];
  if (!propSchema) {
    return false;
  }
  if (propSchema.const !== undefined) {
    return propSchema.const === value;
  }
  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    return propSchema.enum.includes(value);
  }
  return true;
}

function resolveDiscriminatedObjectFields(
  body: Record<string, unknown>,
  flags: FlagDefinition[],
  touchedParents: Set<string>
): void {
  const discriminatedFlags = flags.filter(f => f.descriptor.kind === 'discriminated-object');

  for (const def of discriminatedFlags) {
    const pathKey = def.propertyPath.join('.');
    if (!touchedParents.has(pathKey)) {
      continue;
    }
    const rawObj = getNestedValue(body, def.propertyPath);
    if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
      continue;
    }
    const obj = rawObj as Record<string, unknown>;
    const variants = def.descriptor.objectVariants ?? [];
    const discKey = def.descriptor.discriminatorKey;
    if (!discKey || variants.length === 0) {
      continue;
    }

    const keys = Object.keys(obj);
    if (keys.length === 0) {
      continue;
    }

    const hasExplicitDisc = Object.hasOwn(obj, discKey) && obj[discKey] !== undefined;
    if (hasExplicitDisc) {
      const explicitVal = obj[discKey];
      const matchedVariant = variants.find(v => v.discriminatorValue === explicitVal);
      if (!matchedVariant) {
        continue;
      }
      const allowedProps = matchedVariant.schema.properties ?? {};
      for (const k of keys) {
        if (k === discKey || Object.hasOwn(allowedProps, k)) {
          continue;
        }
        const owners = variants
          .filter(v => v.schema.properties && Object.hasOwn(v.schema.properties, k))
          .map(v => JSON.stringify(v.discriminatorValue));
        const ownerHint =
          owners.length > 0
            ? `is only valid when --${def.flag}.${camelToKebab(discKey)} is ${owners.join(' or ')}`
            : `is not valid for variant ${JSON.stringify(explicitVal)}`;
        throw new FlagParseError(
          `Conflicting options for --${def.flag}: --${def.flag}.${camelToKebab(k)} ${ownerHint} (got ${JSON.stringify(explicitVal)}).`
        );
      }
      for (const [ck, cv] of Object.entries(matchedVariant.constFields)) {
        if (!Object.hasOwn(obj, ck)) {
          obj[ck] = cv;
        }
      }
      continue;
    }

    let candidates = variants.filter(v =>
      keys.every(k => v.schema.properties && Object.hasOwn(v.schema.properties, k))
    );

    if (candidates.length === 0) {
      const details = keys.map(k => {
        const owners = variants
          .filter(v => v.schema.properties && Object.hasOwn(v.schema.properties, k))
          .map(v => v.discriminatorValue);
        const flagLabel = `--${def.flag}.${camelToKebab(k)}`;
        return owners.length > 0 ? `${flagLabel} (${owners.join('|')})` : flagLabel;
      });
      throw new FlagParseError(
        `Conflicting options for --${def.flag}: ${details.join(' and ')} belong to different variants and cannot be combined.`
      );
    }

    if (candidates.length > 1) {
      const narrowed = candidates.filter(v =>
        keys.every(k => variantAcceptsPropertyValue(v, k, obj[k]))
      );
      if (narrowed.length === 1) {
        candidates = narrowed;
      }
    }

    if (candidates.length === 1) {
      const chosen = candidates[0]!;
      for (const [ck, cv] of Object.entries(chosen.constFields)) {
        if (!Object.hasOwn(obj, ck)) {
          obj[ck] = cv;
        }
      }
      continue;
    }

    const discChoices = candidates.map(c => c.discriminatorValue).join('|');
    const providedFlags = keys.map(k => `--${def.flag}.${camelToKebab(k)}`).join(', ');
    throw new FlagParseError(
      `Ambiguous options for --${def.flag}: ${providedFlags} match multiple variants (${candidates.map(c => `${discKey}=${JSON.stringify(c.discriminatorValue)}`).join(', ')}). Specify --${def.flag}.${camelToKebab(discKey)} <${discChoices}> or add a variant-specific option.`
    );
  }
}

function parseFieldValues(rawValues: Array<string | boolean>, def: FlagDefinition): unknown {
  const field = def.descriptor;
  const flagName = def.flag;

  if (field.kind === 'boolean') {
    const last = rawValues[rawValues.length - 1];
    if (typeof last === 'boolean') {
      return last;
    }
    return parseBooleanValue(String(last), flagName);
  }

  const stringValues = rawValues.map(v => String(v));
  const last = stringValues[stringValues.length - 1]!;

  switch (field.kind) {
    case 'string':
      return last;
    case 'integer':
    case 'number':
      return parseNumericValue(last, field.kind, flagName);
    case 'scalar-union': {
      const literals = field.literals ?? [];
      if (literals.includes(last)) {
        return last;
      }
      const trimmed = last.trim();
      if (trimmed !== '' && STRICT_DECIMAL_RE.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) {
          return num;
        }
      }
      // Return raw string so Ajv validator produces a clear error listing valid choices & numeric bounds
      return last;
    }
    case 'media':
      return last;
    case 'media-or-array':
      return parseMediaOrArrayValues(stringValues, field, flagName);
    case 'media-array':
      return parseMediaArrayValues(stringValues, field, flagName);
    case 'media-object':
      return parseMediaObjectValue(last, field, flagName);
    case 'discriminated-object':
      return parseDiscriminatedObjectValue(last, field, flagName);
    case 'object':
    case 'json': {
      const parsed = tryParseJson(last);
      if (!parsed.ok) {
        throw new FlagParseError(`Expected valid JSON for --${flagName}, got: ${last}`);
      }
      return parsed.value;
    }
    case 'array': {
      const out: unknown[] = [];
      for (const v of stringValues) {
        const parsed = tryParseJson(v);
        if (parsed.ok) {
          if (Array.isArray(parsed.value)) {
            out.push(...parsed.value);
          } else {
            out.push(parsed.value);
          }
        } else {
          out.push(v);
        }
      }
      return out;
    }
  }
}

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isArrayIndex(seg: string): boolean {
  return /^(0|[1-9]\d*)$/.test(seg);
}

export function setNestedValue(
  target: Record<string, unknown>,
  pathSegments: string[],
  value: unknown,
  opts?: { replace?: boolean }
): void {
  if (pathSegments.length === 0) {
    return;
  }
  for (const seg of pathSegments) {
    if (FORBIDDEN_PATH_KEYS.has(seg)) {
      throw new FlagParseError(`Disallowed property segment "${seg}".`);
    }
  }
  let cursor: Record<string, unknown> | unknown[] = target;
  for (let i = 0; i < pathSegments.length - 1; i++) {
    const seg = pathSegments[i]!;
    const nextSeg = pathSegments[i + 1]!;
    if (Array.isArray(cursor)) {
      if (!isArrayIndex(seg)) {
        throw new FlagParseError(`Expected numeric array index at "${seg}".`);
      }
      const idx = Number(seg);
      const existing = cursor[idx];
      if (!existing || typeof existing !== 'object') {
        cursor[idx] = isArrayIndex(nextSeg) ? [] : {};
      }
      cursor = cursor[idx] as Record<string, unknown> | unknown[];
      continue;
    }
    const hasOwn = Object.hasOwn(cursor, seg);
    const existing: unknown = hasOwn ? cursor[seg] : undefined;
    if (Array.isArray(existing) && isArrayIndex(nextSeg)) {
      cursor = existing;
      continue;
    }
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      cursor[seg] = isArrayIndex(nextSeg) ? [] : {};
    }
    cursor = cursor[seg] as Record<string, unknown> | unknown[];
  }
  const leaf = pathSegments[pathSegments.length - 1]!;
  if (Array.isArray(cursor)) {
    if (!isArrayIndex(leaf)) {
      throw new FlagParseError(`Expected numeric array index at "${leaf}".`);
    }
    const idx = Number(leaf);
    const prev = cursor[idx];
    if (
      !opts?.replace &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      prev &&
      typeof prev === 'object' &&
      !Array.isArray(prev)
    ) {
      cursor[idx] = {
        ...(prev as Record<string, unknown>),
        ...(value as Record<string, unknown>),
      };
    } else {
      cursor[idx] = value;
    }
    return;
  }
  const prev = Object.hasOwn(cursor, leaf) ? cursor[leaf] : undefined;
  if (
    !opts?.replace &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    prev &&
    typeof prev === 'object' &&
    !Array.isArray(prev)
  ) {
    cursor[leaf] = {
      ...(prev as Record<string, unknown>),
      ...(value as Record<string, unknown>),
    };
  } else {
    cursor[leaf] = value;
  }
}

export function parseParamAssignment(
  raw: string,
  opts?: { keepAsString?: (pathSegments: string[]) => boolean }
): { pathSegments: string[]; value: unknown } {
  const eqIdx = raw.indexOf('=');
  if (eqIdx <= 0) {
    throw new FlagParseError(`Invalid --param "${raw}". Expected format: key=value`);
  }
  const key = raw.slice(0, eqIdx).trim();
  const rawVal = raw.slice(eqIdx + 1);
  if (!key) {
    throw new FlagParseError(`Invalid --param "${raw}". Key cannot be empty.`);
  }
  const pathSegments = key.split('.').filter(Boolean);
  if (pathSegments.length === 0) {
    throw new FlagParseError(`Invalid --param "${raw}". Key must contain a property name.`);
  }
  for (const seg of pathSegments) {
    if (FORBIDDEN_PATH_KEYS.has(seg)) {
      throw new FlagParseError(`Disallowed property segment "${seg}" in --param "${raw}".`);
    }
  }
  if (opts?.keepAsString?.(pathSegments)) {
    return { pathSegments, value: rawVal };
  }
  const parsed = tryParseJson(rawVal);
  return {
    pathSegments,
    value: parsed.ok ? parsed.value : rawVal,
  };
}

export function loadInputJson(
  inputPath: string,
  readStdin?: () => string
): Record<string, unknown> {
  let raw: string;
  try {
    raw =
      inputPath === '-'
        ? readStdin
          ? readStdin()
          : fs.readFileSync(0, 'utf8')
        : fs.readFileSync(expandTilde(inputPath), 'utf8');
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : undefined;
    if (inputPath === '-') {
      throw new FlagParseError(
        `Failed to read JSON from stdin (--input -): ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (code === 'ENOENT') {
      throw new FlagParseError(`Input file not found: ${inputPath}`);
    }
    if (code === 'EISDIR') {
      throw new FlagParseError(`Input path is a directory, not a file: ${inputPath}`);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new FlagParseError(`Permission denied reading input file: ${inputPath}`);
    }
    throw new FlagParseError(
      `Failed to read --input file "${inputPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new FlagParseError(
      `Failed to parse JSON from --input ${inputPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FlagParseError(`--input ${inputPath} must contain a JSON object.`);
  }
  return structuredClone(parsed as Record<string, unknown>);
}

export interface BuildBodyOptions {
  modelName: string;
  flags: FlagDefinition[];
  dynamicArgs: string[];
  inputFile?: string;
  baseInput?: Record<string, unknown>;
  params?: string[];
  readStdin?: () => string;
}

/**
 * Parses model-specific CLI arguments, merges `--input` JSON and `--param` overrides,
 * and produces the request body (with local file paths still intact for pre-upload inspection).
 */
export function buildRequestBody(opts: BuildBodyOptions): Record<string, unknown> {
  const lookup = buildFlagLookup(opts.flags);
  const body: Record<string, unknown> = opts.baseInput
    ? structuredClone(opts.baseInput)
    : opts.inputFile
      ? loadInputJson(opts.inputFile, opts.readStdin)
      : {};

  const collected = new Map<FlagDefinition, Array<string | boolean>>();
  const pushVal = (def: FlagDefinition, val: string | boolean) => {
    const existing = collected.get(def);
    if (existing) {
      existing.push(val);
    } else {
      collected.set(def, [val]);
    }
  };

  const args = opts.dynamicArgs;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (!token.startsWith('--')) {
      throw new FlagParseError(`Unexpected positional argument: ${token}`);
    }

    const eqIdx = token.indexOf('=');
    const rawFlag = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    // Handle `--no-<bool-flag>` negation
    if (rawFlag.startsWith('no-') && inlineValue === undefined) {
      const positive = rawFlag.slice(3);
      const posDef = lookup.get(positive);
      if (posDef && posDef.descriptor.kind === 'boolean') {
        pushVal(posDef, false);
        continue;
      }
    }

    const def = lookup.get(rawFlag);
    if (!def) {
      throw new UnknownFlagError(rawFlag);
    }

    if (def.descriptor.kind === 'boolean') {
      if (inlineValue !== undefined) {
        pushVal(def, inlineValue);
      } else {
        const next = args[i + 1];
        if (next !== undefined && /^(true|false|1|0|yes|no)$/i.test(next.trim())) {
          pushVal(def, next);
          i++;
        } else {
          pushVal(def, true);
        }
      }
      continue;
    }

    if (inlineValue !== undefined) {
      pushVal(def, inlineValue);
      continue;
    }

    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new FlagParseError(
        `Option --${rawFlag} requires a value (use --${rawFlag}=<value> if the value starts with "--").`
      );
    }
    pushVal(def, next);
    i++;
  }

  // Apply parent (non-dot-path) flags first so dot-path flags override individual keys cleanly
  const parentEntries: Array<[FlagDefinition, Array<string | boolean>]> = [];
  const childEntries: Array<[FlagDefinition, Array<string | boolean>]> = [];
  for (const entry of collected.entries()) {
    if (entry[0].isDotPath) {
      childEntries.push(entry);
    } else {
      parentEntries.push(entry);
    }
  }

  const touchedDiscriminatedParents = new Set<string>();
  const discriminatedParentKeys = new Set(
    opts.flags
      .filter(f => f.descriptor.kind === 'discriminated-object')
      .map(f => f.propertyPath.join('.'))
  );
  const markTouchedDiscriminatedAncestors = (segments: string[]) => {
    for (let len = 1; len < segments.length; len++) {
      const key = segments.slice(0, len).join('.');
      if (discriminatedParentKeys.has(key)) {
        touchedDiscriminatedParents.add(key);
      }
    }
  };

  for (const [def, vals] of [...parentEntries, ...childEntries]) {
    const parsedValue = parseFieldValues(vals, def);
    const isDiscriminatedParent = def.descriptor.kind === 'discriminated-object';
    setNestedValue(body, def.propertyPath, parsedValue, { replace: isDiscriminatedParent });
    if (isDiscriminatedParent) {
      touchedDiscriminatedParents.add(def.propertyPath.join('.'));
    }
    if (def.isDotPath) {
      markTouchedDiscriminatedAncestors(def.propertyPath);
    }
  }

  // Apply `--param key=value` overrides last, preserving strings for string-typed fields
  const isStringFieldPath = (segments: string[]): boolean => {
    const match = opts.flags.find(
      f =>
        f.propertyPath.length === segments.length &&
        f.propertyPath.every((seg, idx) => seg === segments[idx])
    );
    if (match) {
      return match.descriptor.kind === 'string' || match.descriptor.kind === 'media';
    }
    let bestPrefix: FlagDefinition | undefined;
    for (const f of opts.flags) {
      if (
        f.propertyPath.length < segments.length &&
        f.propertyPath.every((seg, idx) => seg === segments[idx]) &&
        (!bestPrefix || f.propertyPath.length > bestPrefix.propertyPath.length)
      ) {
        bestPrefix = f;
      }
    }
    if (!bestPrefix) {
      return false;
    }
    const leafSchema = resolveSchemaAtPath(
      bestPrefix.descriptor.schema,
      segments.slice(bestPrefix.propertyPath.length)
    );
    return leafSchema ? isStringSchema(leafSchema) : false;
  };
  for (const rawParam of opts.params ?? []) {
    const { pathSegments, value } = parseParamAssignment(rawParam, {
      keepAsString: isStringFieldPath,
    });
    const pathKey = pathSegments.join('.');
    const isDirectDiscriminatedObject =
      discriminatedParentKeys.has(pathKey) &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value);
    setNestedValue(body, pathSegments, value, { replace: isDirectDiscriminatedObject });
    if (isDirectDiscriminatedObject) {
      touchedDiscriminatedParents.add(pathKey);
    }
    markTouchedDiscriminatedAncestors(pathSegments);
  }

  resolveDiscriminatedObjectFields(body, opts.flags, touchedDiscriminatedParents);

  // Always enforce the selected model
  body.model = opts.modelName;

  return body;
}

function schemaHasType(schema: JsonSchema, target: string): boolean {
  return schema.type === target || (Array.isArray(schema.type) && schema.type.includes(target));
}

function resolveSchemaAtPath(rootSchema: JsonSchema, segments: string[]): JsonSchema | undefined {
  let current: JsonSchema | undefined = rootSchema;
  for (const seg of segments) {
    if (!current) {
      return undefined;
    }
    const branches = flattenBranches(current);
    if (isArrayIndex(seg)) {
      const arrayBranch = branches.find(b => schemaHasType(b, 'array') && b.items);
      current = arrayBranch?.items;
    } else {
      const objBranch = branches.find(
        b => schemaHasType(b, 'object') && b.properties && Object.hasOwn(b.properties, seg)
      );
      current = objBranch?.properties?.[seg];
    }
  }
  return current;
}

function isStringSchema(schema: JsonSchema): boolean {
  const nonNull = flattenBranches(schema).filter(b => b.type !== 'null');
  if (nonNull.length === 0) {
    return false;
  }
  return nonNull.every(
    b =>
      b.type === 'string' ||
      (Array.isArray(b.type) && b.type.every(t => t === 'string' || t === 'null')) ||
      typeof b.const === 'string' ||
      (Array.isArray(b.enum) && b.enum.length > 0 && b.enum.every(v => typeof v === 'string'))
  );
}

/**
 * Walks the resolved request body alongside its JSON Schema to locate every local
 * media file path that needs ephemeral uploading before submission.
 */
export function collectLocalMediaLocations(
  body: Record<string, unknown>,
  schema: JsonSchema
): LocalMediaLocation[] {
  const locations: LocalMediaLocation[] = [];

  const visit = (
    value: unknown,
    nodeSchema: JsonSchema | undefined,
    currentPath: Array<string | number>,
    fallbackMediaType?: MediaKind
  ): void => {
    if (value === null || value === undefined || !nodeSchema) {
      return;
    }

    const directMedia = detectMediaType(nodeSchema);

    if (typeof value === 'string') {
      const mediaType = directMedia ?? fallbackMediaType;
      if (mediaType && isLocalMediaPath(value)) {
        locations.push({
          path: currentPath,
          localPath: value,
          mediaType,
        });
      }
      return;
    }

    const branches = flattenBranches(nodeSchema);

    if (Array.isArray(value)) {
      const arrayBranch = branches.find(b => schemaHasType(b, 'array'));
      const itemsSchema = arrayBranch?.items;
      const untypedItems = itemsSchema !== undefined && Object.keys(itemsSchema).length === 0;
      const inferredFallback = directMedia ?? fallbackMediaType;

      for (let idx = 0; idx < value.length; idx++) {
        const item = value[idx];
        if (
          untypedItems &&
          inferredFallback &&
          item &&
          typeof item === 'object' &&
          !Array.isArray(item)
        ) {
          const itemObj = item as Record<string, unknown>;
          if (typeof itemObj.uri === 'string' && isLocalMediaPath(itemObj.uri)) {
            locations.push({
              path: [...currentPath, idx, 'uri'],
              localPath: itemObj.uri,
              mediaType: inferredFallback,
            });
          }
        } else {
          visit(item, itemsSchema, [...currentPath, idx], inferredFallback);
        }
      }
      return;
    }

    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      // Pick best matching object branch (respecting discriminator / const fields if present)
      const objectBranches = branches.filter(b => schemaHasType(b, 'object') && b.properties);
      let matchedBranch: JsonSchema | undefined = objectBranches[0];
      if (objectBranches.length > 1) {
        const discKey = nodeSchema.discriminator?.propertyName ?? 'type';
        const discVal = obj[discKey];
        const byDisc = objectBranches.find(b => b.properties?.[discKey]?.const === discVal);
        if (byDisc) {
          matchedBranch = byDisc;
        }
      }

      if (matchedBranch?.properties) {
        for (const [key, propVal] of Object.entries(obj)) {
          visit(propVal, matchedBranch.properties[key], [...currentPath, key]);
        }
      }
    }
  };

  if (schema.properties) {
    for (const [key, val] of Object.entries(body)) {
      visit(val, schema.properties[key], [key]);
    }
  }

  return locations;
}

function setAtPath(
  root: Record<string, unknown>,
  pathSegments: Array<string | number>,
  value: unknown
): void {
  let cursor: unknown = root;
  for (let i = 0; i < pathSegments.length - 1; i++) {
    const seg = pathSegments[i]!;
    if (Array.isArray(cursor) && typeof seg === 'number') {
      cursor = cursor[seg];
    } else if (cursor && typeof cursor === 'object') {
      cursor = (cursor as Record<string, unknown>)[String(seg)];
    } else {
      return;
    }
  }
  const leaf = pathSegments[pathSegments.length - 1]!;
  if (Array.isArray(cursor) && typeof leaf === 'number') {
    cursor[leaf] = value;
  } else if (cursor && typeof cursor === 'object') {
    (cursor as Record<string, unknown>)[String(leaf)] = value;
  }
}

const MEDIA_PLACEHOLDER_EXT: Record<MediaKind, string> = {
  image: 'png',
  video: 'mp4',
  audio: 'mp3',
};

/**
 * Returns a deep clone of `body` with local media paths temporarily replaced by valid
 * placeholder HTTPS URIs so Ajv can validate the full payload before uploading files.
 */
export function substituteMediaPlaceholders(
  body: Record<string, unknown>,
  locations: LocalMediaLocation[]
): Record<string, unknown> {
  const clone = structuredClone(body);
  locations.forEach((loc, idx) => {
    const ext = MEDIA_PLACEHOLDER_EXT[loc.mediaType] ?? 'bin';
    setAtPath(clone, loc.path, `https://placeholder.invalid/upload-${idx}.${ext}`);
  });
  return clone;
}

/**
 * Returns a deep clone of `body` with local media paths replaced by uploaded `runway://` URIs.
 */
export function applyUploadedMediaUris(
  body: Record<string, unknown>,
  locations: LocalMediaLocation[],
  uploadedUris: Map<string, string>
): Record<string, unknown> {
  const clone = structuredClone(body);
  for (const loc of locations) {
    const resolvedKey = path.resolve(expandTilde(loc.localPath));
    const uri = uploadedUris.get(resolvedKey) ?? uploadedUris.get(loc.localPath);
    if (!uri) {
      throw new Error(`Missing uploaded URI for local file: ${loc.localPath}`);
    }
    setAtPath(clone, loc.path, uri);
  }
  return clone;
}
