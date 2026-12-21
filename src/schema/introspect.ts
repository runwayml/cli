import type { JsonSchema } from '../catalog/types.js';

export type MediaKind = 'image' | 'video' | 'audio';
export type ScalarValue = string | number | boolean;

export interface MediaObjectVariant {
  mediaType: MediaKind;
  discriminatorKey?: string;
  discriminatorValue?: string;
  constFields: Record<string, unknown>;
}

export interface DiscriminatedObjectVariant {
  discriminatorKey: string;
  discriminatorValue: string;
  constFields: Record<string, unknown>;
  /** All properties of this variant (including discriminator and nested fields). */
  children: FieldDescriptor[];
  /** Required non-const property names for this variant. */
  requiredKeys: string[];
  schema: JsonSchema;
}

export type FieldKind =
  | 'string'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'scalar-union'
  | 'media'
  | 'media-or-array'
  | 'media-array'
  | 'media-object'
  | 'discriminated-object'
  | 'object'
  | 'array'
  | 'json';

export interface FieldDescriptor {
  name: string;
  path: string[];
  kind: FieldKind;
  required: boolean;
  description?: string;
  deprecated?: boolean;
  defaultValue?: unknown;
  // String / enum / const
  enumValues?: ScalarValue[];
  allowCustomString?: boolean;
  constValue?: ScalarValue;
  format?: string;
  minLength?: number;
  maxLength?: number;
  // Numeric bounds (with ±MAX_SAFE_INTEGER already stripped)
  numericType?: 'integer' | 'number';
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  // Scalar union literals (e.g. duration: integer | "auto")
  literals?: ScalarValue[];
  // Media fields
  mediaType?: MediaKind;
  mediaTypes?: MediaKind[];
  positions?: string[];
  positionRequired?: boolean;
  constFields?: Record<string, unknown>;
  extraStringFields?: string[];
  mediaVariants?: MediaObjectVariant[];
  // Array bounds
  minItems?: number;
  maxItems?: number;
  // Nullable / multi-type schemas (e.g. type: ["string", "null"])
  nullable?: boolean;
  acceptedTypes?: string[];
  // Discriminated object union (e.g. tagged oneOf/anyOf of object variants)
  discriminatorKey?: string;
  objectVariants?: DiscriminatedObjectVariant[];
  /** For child fields of a discriminated object union: variant discriminator values that accept this child. */
  variantValues?: string[];
  // Nested object children
  children?: FieldDescriptor[];
  // Raw schema reference
  schema: JsonSchema;
}

export const MEDIA_DATA_URI_PATTERN = /\^data:(image|video|audio)\\?\//;

export function isScalar(value: unknown): value is ScalarValue {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

export function stripSentinelBound(value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === Number.MAX_SAFE_INTEGER || value === -Number.MAX_SAFE_INTEGER) {
    return undefined;
  }
  return value;
}

/** Recursively flatten nested `anyOf` and `oneOf` union branches. */
export function flattenBranches(schema: JsonSchema): JsonSchema[] {
  const out: JsonSchema[] = [];
  if (schema.anyOf && schema.anyOf.length > 0) {
    for (const sub of schema.anyOf) {
      out.push(...flattenBranches(sub));
    }
    return out;
  }
  if (schema.oneOf && schema.oneOf.length > 0) {
    for (const sub of schema.oneOf) {
      out.push(...flattenBranches(sub));
    }
    return out;
  }
  return [schema];
}

/** Detect a media URI schema via the `^data:(image|video|audio)\/` pattern in any branch. */
export function detectMediaType(schema: JsonSchema | undefined): MediaKind | undefined {
  if (!schema) {
    return undefined;
  }
  for (const branch of flattenBranches(schema)) {
    if (typeof branch.pattern === 'string') {
      const match = MEDIA_DATA_URI_PATTERN.exec(branch.pattern);
      if (match) {
        return match[1] as MediaKind;
      }
    }
  }
  return undefined;
}

function extractConstFields(
  properties: Record<string, JsonSchema> | undefined,
  excludeKeys: Set<string>
): Record<string, unknown> {
  const consts: Record<string, unknown> = {};
  if (!properties) {
    return consts;
  }
  for (const [key, prop] of Object.entries(properties)) {
    if (excludeKeys.has(key)) {
      continue;
    }
    if (prop.const !== undefined) {
      consts[key] = prop.const;
    } else if (prop.enum && prop.enum.length === 1) {
      consts[key] = prop.enum[0];
    }
  }
  return consts;
}

function extractPositions(itemSchema: JsonSchema | undefined): {
  positions?: string[];
  positionRequired?: boolean;
} {
  const posProp = itemSchema?.properties?.position;
  if (!posProp) {
    return {};
  }
  const positions: string[] = [];
  for (const branch of flattenBranches(posProp)) {
    if (branch.enum) {
      for (const v of branch.enum) {
        if (typeof v === 'string' && !positions.includes(v)) {
          positions.push(v);
        }
      }
    } else if (typeof branch.const === 'string' && !positions.includes(branch.const)) {
      positions.push(branch.const);
    }
  }
  if (positions.length === 0) {
    return {};
  }
  return {
    positions,
    positionRequired: itemSchema?.required?.includes('position') ?? false,
  };
}

function extractExtraStringFields(
  properties: Record<string, JsonSchema> | undefined,
  constFields: Record<string, unknown>
): string[] {
  if (!properties) {
    return [];
  }
  const extras: string[] = [];
  for (const [key, prop] of Object.entries(properties)) {
    if (key === 'uri' || key === 'position' || key in constFields) {
      continue;
    }
    if (prop.type === 'string') {
      extras.push(key);
    }
  }
  return extras;
}

function detectMediaObjectVariants(schema: JsonSchema): MediaObjectVariant[] | undefined {
  const topBranches =
    schema.oneOf && schema.oneOf.length > 0
      ? schema.oneOf
      : schema.anyOf && schema.anyOf.length > 0
        ? schema.anyOf
        : [schema];

  if (topBranches.length === 0) {
    return undefined;
  }

  const discriminatorKey = schema.discriminator?.propertyName;
  const variants: MediaObjectVariant[] = [];

  for (const branch of topBranches) {
    if (branch.type !== 'object' || !branch.properties?.uri) {
      return undefined;
    }
    const mediaType = detectMediaType(branch.properties.uri);
    if (!mediaType) {
      return undefined;
    }
    const constFields = extractConstFields(branch.properties, new Set(['uri']));
    const discKey = discriminatorKey ?? (typeof constFields.type === 'string' ? 'type' : undefined);
    const discVal =
      discKey && typeof constFields[discKey] === 'string'
        ? (constFields[discKey] as string)
        : undefined;
    variants.push({
      mediaType,
      discriminatorKey: discKey,
      discriminatorValue: discVal,
      constFields,
    });
  }

  return variants.length > 0 ? variants : undefined;
}

function getStringConstValue(prop: JsonSchema | undefined): string | undefined {
  if (!prop) {
    return undefined;
  }
  if (typeof prop.const === 'string') {
    return prop.const;
  }
  if (Array.isArray(prop.enum) && prop.enum.length === 1 && typeof prop.enum[0] === 'string') {
    return prop.enum[0];
  }
  return undefined;
}

function findDiscriminatorKey(branches: JsonSchema[], explicitKey?: string): string | undefined {
  const isValidKey = (key: string): boolean => {
    const seen = new Set<string>();
    for (const branch of branches) {
      const val = getStringConstValue(branch.properties?.[key]);
      if (val === undefined || seen.has(val)) {
        return false;
      }
      seen.add(val);
    }
    return seen.size === branches.length;
  };

  if (explicitKey && isValidKey(explicitKey)) {
    return explicitKey;
  }

  const firstProps = Object.keys(branches[0]?.properties ?? {});
  const candidates = firstProps.filter(isValidKey);
  if (candidates.length === 0) {
    return undefined;
  }
  return candidates.includes('type') ? 'type' : candidates[0];
}

function mergeVariantChildDescriptors(
  discriminatorKey: string,
  variants: DiscriminatedObjectVariant[],
  parentPath: string[]
): FieldDescriptor[] {
  const merged: FieldDescriptor[] = [];

  // Expose the discriminator itself as a choice dot-path flag
  const discValues = variants.map(v => v.discriminatorValue);
  merged.push({
    name: discriminatorKey,
    path: [...parentPath, discriminatorKey],
    kind: 'string',
    required: false,
    enumValues: discValues,
    description: `Variant discriminator (${discValues.join(' | ')})`,
    schema: { type: 'string', enum: discValues },
  });

  // Collect all non-discriminator properties across variants in declaration order
  const byName = new Map<string, Array<{ variantValue: string; descriptor: FieldDescriptor }>>();
  for (const variant of variants) {
    for (const child of variant.children) {
      if (child.name === discriminatorKey) {
        continue;
      }
      const list = byName.get(child.name);
      const entry = { variantValue: variant.discriminatorValue, descriptor: child };
      if (list) {
        list.push(entry);
      } else {
        byName.set(child.name, [entry]);
      }
    }
  }

  for (const [childName, entries] of byName.entries()) {
    const variantValues = entries.map(e => e.variantValue);
    if (entries.length === 1) {
      merged.push({
        ...entries[0]!.descriptor,
        required: false,
        variantValues,
      });
      continue;
    }

    const first = entries[0]!.descriptor;
    const sameKind = entries.every(e => e.descriptor.kind === first.kind);
    const allHaveEnums = entries.every(
      e => e.descriptor.enumValues && e.descriptor.enumValues.length > 0
    );
    const mergedEnums = allHaveEnums
      ? [...new Set(entries.flatMap(e => e.descriptor.enumValues ?? []))]
      : undefined;

    if (sameKind) {
      merged.push({
        ...first,
        required: false,
        enumValues: mergedEnums ?? first.enumValues,
        variantValues,
      });
    } else {
      merged.push({
        name: childName,
        path: [...parentPath, childName],
        kind: 'string',
        required: false,
        description: first.description,
        variantValues,
        schema: { anyOf: entries.map(e => e.descriptor.schema) },
      });
    }
  }

  return merged;
}

function detectDiscriminatedObjectUnion(
  schema: JsonSchema,
  path: string[]
):
  | {
      discriminatorKey: string;
      variants: DiscriminatedObjectVariant[];
      children: FieldDescriptor[];
      nullable?: boolean;
    }
  | undefined {
  if (!schema.oneOf && !schema.anyOf) {
    return undefined;
  }
  const flat = flattenBranches(schema);
  const nonNullBranches = flat.filter(b => b.type !== 'null');
  const nullable = nonNullBranches.length < flat.length;
  if (nonNullBranches.length === 0) {
    return undefined;
  }
  if (
    nonNullBranches.length === 1 &&
    !schema.discriminator?.propertyName &&
    !Object.values(nonNullBranches[0]?.properties ?? {}).some(p => typeof p.const === 'string')
  ) {
    return undefined;
  }

  for (const branch of nonNullBranches) {
    const isObj = branch.type === 'object' || (!branch.type && branch.properties !== undefined);
    if (!isObj || !branch.properties || Object.keys(branch.properties).length === 0) {
      return undefined;
    }
  }

  const discriminatorKey = findDiscriminatorKey(
    nonNullBranches,
    schema.discriminator?.propertyName
  );
  if (!discriminatorKey) {
    return undefined;
  }

  const variants: DiscriminatedObjectVariant[] = [];
  for (const branch of nonNullBranches) {
    const discriminatorValue = getStringConstValue(branch.properties?.[discriminatorKey]);
    if (discriminatorValue === undefined) {
      return undefined;
    }
    const constFields = extractConstFields(branch.properties, new Set());
    const reqSet = new Set(branch.required ?? []);
    const children = Object.entries(branch.properties!).map(([childName, childSchema]) =>
      describeProperty(childName, childSchema, reqSet.has(childName), path)
    );
    const requiredKeys = (branch.required ?? []).filter(k => !(k in constFields));
    variants.push({
      discriminatorKey,
      discriminatorValue,
      constFields,
      children,
      requiredKeys,
      schema: branch,
    });
  }

  return {
    discriminatorKey,
    variants,
    children: mergeVariantChildDescriptors(discriminatorKey, variants, path),
    nullable: nullable || undefined,
  };
}

export function getSingleShorthandProperty(
  variant: DiscriminatedObjectVariant
): FieldDescriptor | undefined {
  const nonConstChildren = variant.children.filter(c => !(c.name in variant.constFields));
  if (variant.requiredKeys.length === 1) {
    return nonConstChildren.find(c => c.name === variant.requiredKeys[0]);
  }
  if (variant.requiredKeys.length === 0 && nonConstChildren.length === 1) {
    return nonConstChildren[0];
  }
  return undefined;
}

function isUntypedItemsSchema(items: JsonSchema | undefined): boolean {
  return items !== undefined && Object.keys(items).length === 0;
}

export function describeProperty(
  name: string,
  schema: JsonSchema,
  required: boolean,
  parentPath: string[] = []
): FieldDescriptor {
  const path = [...parentPath, name];
  const base: Omit<FieldDescriptor, 'kind'> = {
    name,
    path,
    required,
    description: schema.description,
    deprecated: schema.deprecated,
    defaultValue: schema.default,
    schema,
  };

  if (Array.isArray(schema.type)) {
    const uniqueTypes = [...new Set(schema.type)];
    const hasNull = uniqueTypes.includes('null');
    const nonNull = uniqueTypes.filter(t => t !== 'null');
    if (nonNull.length === 1) {
      const inner = describeProperty(name, { ...schema, type: nonNull[0] }, required, parentPath);
      return {
        ...inner,
        schema,
        nullable: hasNull || undefined,
      };
    }
    if (uniqueTypes.length > 0) {
      return {
        ...base,
        kind: 'json',
        acceptedTypes: uniqueTypes,
        nullable: hasNull || undefined,
      };
    }
  }

  const flat = flattenBranches(schema);
  const directMedia = detectMediaType(schema);
  const arrayBranch = flat.find(b => b.type === 'array');
  const arrayItem = arrayBranch?.items;
  const arrayItemMedia = arrayItem?.properties?.uri
    ? detectMediaType(arrayItem.properties.uri)
    : undefined;
  const arrayItemVariants =
    !arrayItemMedia && arrayItem ? detectMediaObjectVariants(arrayItem) : undefined;

  // 1. Single-or-array media union (e.g. promptImage, references on klingO3, wan3)
  if (directMedia && arrayBranch && (arrayItemMedia || isUntypedItemsSchema(arrayItem))) {
    const { positions, positionRequired } = extractPositions(arrayItem);
    const constFields = extractConstFields(arrayItem?.properties, new Set(['uri', 'position']));
    const extraStringFields = extractExtraStringFields(arrayItem?.properties, constFields);
    return {
      ...base,
      kind: 'media-or-array',
      mediaType: directMedia,
      positions,
      positionRequired,
      constFields: Object.keys(constFields).length > 0 ? constFields : undefined,
      extraStringFields: extraStringFields.length > 0 ? extraStringFields : undefined,
      minItems: arrayBranch.minItems,
      maxItems: arrayBranch.maxItems,
    };
  }

  // 2. Pure media URI string
  if (directMedia) {
    return {
      ...base,
      kind: 'media',
      mediaType: directMedia,
    };
  }

  // 3. Array of media reference objects (e.g. referenceImages, referenceAudio, referenceVideos, gen4_aleph references)
  if (arrayBranch && (arrayItemMedia || arrayItemVariants)) {
    if (arrayItemMedia) {
      const { positions, positionRequired } = extractPositions(arrayItem);
      const constFields = extractConstFields(arrayItem?.properties, new Set(['uri', 'position']));
      const extraStringFields = extractExtraStringFields(arrayItem?.properties, constFields);
      return {
        ...base,
        kind: 'media-array',
        mediaType: arrayItemMedia,
        positions,
        positionRequired,
        constFields: Object.keys(constFields).length > 0 ? constFields : undefined,
        extraStringFields: extraStringFields.length > 0 ? extraStringFields : undefined,
        minItems: arrayBranch.minItems,
        maxItems: arrayBranch.maxItems,
      };
    }

    const variants = arrayItemVariants!;
    const mediaTypes = [...new Set(variants.map(v => v.mediaType))];
    const defaultConsts = variants.length === 1 ? variants[0]!.constFields : undefined;
    return {
      ...base,
      kind: 'media-array',
      mediaType: mediaTypes[0],
      mediaTypes,
      mediaVariants: variants,
      constFields:
        defaultConsts && Object.keys(defaultConsts).length > 0 ? defaultConsts : undefined,
      minItems: arrayBranch.minItems,
      maxItems: arrayBranch.maxItems,
    };
  }

  // 4. Single media object or discriminated oneOf of media objects (e.g. act_two character/reference)
  const mediaVariants = detectMediaObjectVariants(schema);
  if (mediaVariants) {
    const mediaTypes = [...new Set(mediaVariants.map(v => v.mediaType))];
    return {
      ...base,
      kind: 'media-object',
      mediaType: mediaTypes[0],
      mediaTypes,
      mediaVariants,
    };
  }

  // 4b. Generic discriminated object union (e.g. TTS `voice`, tagged object oneOf/anyOf)
  const discriminated = detectDiscriminatedObjectUnion(schema, path);
  if (discriminated) {
    return {
      ...base,
      kind: 'discriminated-object',
      discriminatorKey: discriminated.discriminatorKey,
      objectVariants: discriminated.variants,
      children: discriminated.children,
      nullable: discriminated.nullable,
    };
  }

  // 5. Scalar + literal union (e.g. duration: integer(4..30) | "auto")
  const numericBranch = flat.find(b => b.type === 'integer' || b.type === 'number');
  const freeNumericBranch = flat.find(
    b => (b.type === 'integer' || b.type === 'number') && b.const === undefined && !b.enum
  );
  const literalValues: ScalarValue[] = [];
  for (const b of flat) {
    if (b.const !== undefined && isScalar(b.const)) {
      literalValues.push(b.const);
    } else if (b.enum) {
      for (const v of b.enum) {
        if (isScalar(v)) {
          literalValues.push(v);
        }
      }
    }
  }

  if (freeNumericBranch && literalValues.length > 0) {
    return {
      ...base,
      kind: 'scalar-union',
      numericType: freeNumericBranch.type as 'integer' | 'number',
      minimum: stripSentinelBound(freeNumericBranch.minimum),
      maximum: stripSentinelBound(freeNumericBranch.maximum),
      exclusiveMinimum: stripSentinelBound(freeNumericBranch.exclusiveMinimum),
      exclusiveMaximum: stripSentinelBound(freeNumericBranch.exclusiveMaximum),
      literals: literalValues,
    };
  }

  // 6. Standard integer / number (including numeric const/enum unions like 5 | 10)
  const allNumericBranches =
    flat.length > 0 &&
    flat.every(
      b =>
        b.type === 'integer' ||
        b.type === 'number' ||
        typeof b.const === 'number' ||
        (Array.isArray(b.enum) && b.enum.length > 0 && b.enum.every(v => typeof v === 'number'))
    );
  if (allNumericBranches) {
    const inferredKind =
      numericBranch?.type === 'integer' ||
      (!numericBranch && literalValues.every(v => typeof v === 'number' && Number.isInteger(v)))
        ? 'integer'
        : 'number';
    return {
      ...base,
      kind: inferredKind,
      numericType: inferredKind,
      minimum: stripSentinelBound(numericBranch?.minimum),
      maximum: stripSentinelBound(numericBranch?.maximum),
      exclusiveMinimum: stripSentinelBound(numericBranch?.exclusiveMinimum),
      exclusiveMaximum: stripSentinelBound(numericBranch?.exclusiveMaximum),
      enumValues: literalValues.length > 0 ? literalValues : undefined,
    };
  }

  // 7. Boolean
  if (schema.type === 'boolean' || (flat.length === 1 && flat[0]?.type === 'boolean')) {
    return {
      ...base,
      kind: 'boolean',
    };
  }

  // 8. String / enum / const (including enum | custom string unions like Seedream ratio)
  const stringBranch = flat.find(b => b.type === 'string');
  if (
    stringBranch &&
    flat.every(b => b.type === 'string' || b.const !== undefined || b.enum !== undefined)
  ) {
    const hasFreeStringBranch = flat.some(
      b => b.type === 'string' && b.const === undefined && !b.enum
    );
    return {
      ...base,
      kind: 'string',
      enumValues: literalValues.length > 0 ? literalValues : undefined,
      allowCustomString: hasFreeStringBranch && literalValues.length > 0 ? true : undefined,
      constValue: schema.const !== undefined && isScalar(schema.const) ? schema.const : undefined,
      format: stringBranch.format,
      minLength: stringBranch.minLength,
      maxLength: stringBranch.maxLength,
    };
  }

  // 9. Object with known properties
  if (schema.type === 'object' && schema.properties) {
    const reqSet = new Set(schema.required ?? []);
    const children = Object.entries(schema.properties).map(([childName, childSchema]) =>
      describeProperty(childName, childSchema, reqSet.has(childName), path)
    );
    return {
      ...base,
      kind: 'object',
      children,
    };
  }

  // 10. Generic array
  if (arrayBranch) {
    return {
      ...base,
      kind: 'array',
      minItems: arrayBranch.minItems,
      maxItems: arrayBranch.maxItems,
    };
  }

  return {
    ...base,
    kind: 'json',
  };
}

export function introspectSchema(schema: JsonSchema): FieldDescriptor[] {
  const properties = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const fields: FieldDescriptor[] = [];

  for (const [name, propSchema] of Object.entries(properties)) {
    if (name === 'model') {
      continue;
    }
    fields.push(describeProperty(name, propSchema, required.has(name), []));
  }

  return fields;
}
