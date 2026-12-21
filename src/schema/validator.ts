import type { ErrorObject, ValidateFunction } from 'ajv';
import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { JsonSchema } from '../catalog/types.js';
import { buildFlagsFromFields, camelToKebab } from './flagBuilder.js';
import { detectMediaType, introspectSchema, stripSentinelBound } from './introspect.js';

// Handle ESM/CJS interop cleanly across Node + tsx/vitest + tsup bundles
const Ajv2020 = (
  typeof Ajv2020Module === 'function'
    ? Ajv2020Module
    : (Ajv2020Module as unknown as { default: typeof Ajv2020Module }).default
) as typeof Ajv2020Module;

const addFormats = (
  typeof addFormatsModule === 'function'
    ? addFormatsModule
    : (addFormatsModule as unknown as { default: typeof addFormatsModule }).default
) as typeof addFormatsModule;

export interface ValidationIssue {
  field: string;
  flag: string;
  message: string;
  /** True when the message lists only some of the allowed values. */
  truncated?: boolean;
}

// Lists longer than this are shortened, and the error points to the full list instead
const MAX_ENUM_VALUES_SHOWN = 20;

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}

const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
});
addFormats(ajv);

const compiledCache = new WeakMap<JsonSchema, ValidateFunction>();
const registeredFlagsCache = new WeakMap<JsonSchema, Set<string>>();

function getRegisteredFlags(schema: JsonSchema): Set<string> {
  const cached = registeredFlagsCache.get(schema);
  if (cached) {
    return cached;
  }
  const fields = introspectSchema(schema);
  const flags = buildFlagsFromFields(fields);
  const set = new Set<string>(flags.map(f => f.flag));
  registeredFlagsCache.set(schema, set);
  return set;
}

function getValidator(schema: JsonSchema): ValidateFunction {
  const cached = compiledCache.get(schema);
  if (cached) {
    return cached;
  }
  const fn = ajv.compile(schema);
  compiledCache.set(schema, fn);
  return fn;
}

function decodeJsonPointerSegment(seg: string): string {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

function splitInstancePath(instancePath: string): string[] {
  if (!instancePath) {
    return [];
  }
  return instancePath.split('/').slice(1).map(decodeJsonPointerSegment);
}

function instancePathToField(instancePath: string): { field: string; flag: string } {
  if (!instancePath) {
    return { field: '(root)', flag: '' };
  }
  const segments = splitInstancePath(instancePath);
  const field = segments.join('.');
  const flagParts = segments.map(seg => (/^\d+$/.test(seg) ? `[${seg}]` : camelToKebab(seg)));
  const flag = `--${flagParts.join('.').replace(/\.\[/g, '[')}`;
  return { field, flag };
}

function branchMatchesDiscriminators(
  branch: JsonSchema,
  value: Record<string, unknown>
): boolean | undefined {
  if (!branch.properties) {
    return undefined;
  }
  let sawConst = false;
  for (const [k, propSchema] of Object.entries(branch.properties)) {
    if (propSchema.const !== undefined) {
      sawConst = true;
      if (value[k] !== propSchema.const) {
        return false;
      }
    }
  }
  return sawConst ? true : undefined;
}

function lookupPropertySchema(
  schema: JsonSchema,
  instancePath: string,
  body?: Record<string, unknown>
): JsonSchema | undefined {
  const segments = splitInstancePath(instancePath);
  let cursor: JsonSchema | undefined = schema;
  let valueCursor: unknown = body;

  for (const seg of segments) {
    if (!cursor) return undefined;
    if (/^\d+$/.test(seg)) {
      if (cursor.items) {
        cursor = cursor.items;
      } else {
        const unionBranches: JsonSchema[] = cursor.anyOf ?? cursor.oneOf ?? [];
        const arrBranch = unionBranches.find(b => b.type === 'array');
        cursor = arrBranch?.items;
      }
      valueCursor = Array.isArray(valueCursor) ? valueCursor[Number(seg)] : undefined;
    } else if (cursor.properties?.[seg]) {
      cursor = cursor.properties[seg];
      valueCursor =
        valueCursor && typeof valueCursor === 'object' && !Array.isArray(valueCursor)
          ? (valueCursor as Record<string, unknown>)[seg]
          : undefined;
    } else {
      const unionBranches: JsonSchema[] = cursor.anyOf ?? cursor.oneOf ?? [];
      let nextSchema: JsonSchema | undefined;
      if (valueCursor && typeof valueCursor === 'object' && !Array.isArray(valueCursor)) {
        const valObj = valueCursor as Record<string, unknown>;
        const matched = unionBranches.find(
          b => branchMatchesDiscriminators(b, valObj) === true && b.properties?.[seg]
        );
        nextSchema = matched?.properties?.[seg];
      }
      if (!nextSchema) {
        const fallback = unionBranches.find(b => b.properties?.[seg]);
        nextSchema = fallback?.properties?.[seg];
      }
      if (!nextSchema) {
        return undefined;
      }
      cursor = nextSchema;
      valueCursor =
        valueCursor && typeof valueCursor === 'object' && !Array.isArray(valueCursor)
          ? (valueCursor as Record<string, unknown>)[seg]
          : undefined;
    }
  }
  return cursor;
}

function lookupValueAtPath(body: Record<string, unknown>, instancePath: string): unknown {
  if (!instancePath) {
    return body;
  }
  const segments = splitInstancePath(instancePath);
  let cursor: unknown = body;
  for (const seg of segments) {
    if (Array.isArray(cursor) && /^\d+$/.test(seg)) {
      cursor = cursor[Number(seg)];
    } else if (cursor && typeof cursor === 'object') {
      cursor = (cursor as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cursor;
}

function hasCliFlagForNestedProperty(
  rootSchema: JsonSchema,
  parentPathSegments: string[],
  missingProp: string
): boolean {
  const allSegments = [...parentPathSegments, missingProp];
  if (allSegments.some(seg => /^\d+$/.test(seg))) {
    return false;
  }
  const candidateFlag = allSegments.map(camelToKebab).join('.');
  return getRegisteredFlags(rootSchema).has(candidateFlag);
}

/**
 * Resolves an Ajv `instancePath` into a display label that only suggests a nested
 * `--parent.child` flag when that CLI flag is actually registered by `buildFlagsFromFields`.
 */
function resolveInstanceTarget(
  rootSchema: JsonSchema,
  instancePath: string
): { field: string; flag: string; label: string } {
  const { field, flag } = instancePathToField(instancePath);
  if (!instancePath) {
    return { field, flag, label: field };
  }
  const segments = splitInstancePath(instancePath);
  if (segments.length <= 1) {
    return { field, flag, label: flag || field };
  }

  const registered = getRegisteredFlags(rootSchema);
  if (segments.every(seg => !/^\d+$/.test(seg))) {
    const fullFlagName = segments.map(camelToKebab).join('.');
    if (registered.has(fullFlagName)) {
      const fullFlag = `--${fullFlagName}`;
      return { field, flag: fullFlag, label: fullFlag };
    }
    // Fall back to the deepest registered ancestor flag so we never suggest a nonexistent flag
    for (let len = segments.length - 1; len >= 1; len--) {
      const prefixName = segments.slice(0, len).map(camelToKebab).join('.');
      if (registered.has(prefixName) || len === 1) {
        const parentFlag = `--${prefixName}`;
        const propPath = segments.slice(len).join('.');
        return {
          field,
          flag: parentFlag,
          label: `property "${propPath}" in ${parentFlag}`,
        };
      }
    }
  }

  // Paths containing array indices (e.g. /referenceImages/0/tag)
  let lastIndexPos = -1;
  for (let i = 0; i < segments.length; i++) {
    if (/^\d+$/.test(segments[i]!)) {
      lastIndexPos = i;
    }
  }
  if (lastIndexPos >= 0 && lastIndexPos < segments.length - 1) {
    const containerFlagParts = segments
      .slice(0, lastIndexPos + 1)
      .map(seg => (/^\d+$/.test(seg) ? `[${seg}]` : camelToKebab(seg)));
    const containerFlag = `--${containerFlagParts.join('.').replace(/\.\[/g, '[')}`;
    const propPath = segments.slice(lastIndexPos + 1).join('.');
    return {
      field,
      flag: containerFlag,
      label: `property "${propPath}" in ${containerFlag}`,
    };
  }

  return { field, flag, label: flag || field };
}

const EXAMPLE_UUID = '3f6c1e2a-9b4d-4c8e-a1f2-5d6e7f8a9b0c';

function formatValueSuffix(rawValue: unknown): string {
  if (typeof rawValue !== 'string') {
    return '';
  }
  const displayValue = rawValue.length > 64 ? `${rawValue.slice(0, 64)}...` : rawValue;
  return ` value ${JSON.stringify(displayValue)}`;
}

function isUuidPattern(pattern: string | undefined): boolean {
  if (!pattern) {
    return false;
  }
  return /^\^\(?\[0-9a-f(?:A-F)?\]\{8\}-\[0-9a-f(?:A-F)?\]\{4\}-[1-8]?\[0-9a-f(?:A-F)?\]\{[34]\}-(?:\[[0-9a-fA-F]+\])?\[0-9a-f(?:A-F)?\]\{[34]\}-\[0-9a-f(?:A-F)?\]\{12\}\)?\$$/.test(
    pattern
  );
}

function describeIdentifierPattern(
  pattern: string | undefined,
  propSchema?: JsonSchema
): string | undefined {
  if (!pattern) {
    return undefined;
  }
  const match = /^\^\[(a-z(?:A-Z)?)\]\[(a-z(?:A-Z)?0-9_)(-)?\](\+|\*|\{(\d+)(?:,(\d*))?\})\$$/.exec(
    pattern
  );
  if (!match) {
    return undefined;
  }
  const [, startRange, bodyRange, hasHyphen, quantifier, minRepeat, maxRepeat] = match;
  const lowercaseOnly = startRange === 'a-z' && bodyRange === 'a-z0-9_';
  const letterDesc = lowercaseOnly ? 'a lowercase letter' : 'a letter';
  const bodyLetters = lowercaseOnly ? 'lowercase letters' : 'letters';
  const allowedChars = hasHyphen
    ? `${bodyLetters}, digits, underscores, or hyphens`
    : `${bodyLetters}, digits, or underscores`;

  let regexMin = 1;
  let regexMax: number | undefined;
  if (quantifier === '+') {
    regexMin = 2;
  } else if (quantifier?.startsWith('{') && minRepeat !== undefined) {
    regexMin = Number(minRepeat) + 1;
    if (quantifier.includes(',')) {
      regexMax = maxRepeat ? Number(maxRepeat) + 1 : undefined;
    } else {
      regexMax = regexMin;
    }
  }

  const schemaMin =
    typeof propSchema?.minLength === 'number' && Number.isFinite(propSchema.minLength)
      ? propSchema.minLength
      : undefined;
  const schemaMax =
    typeof propSchema?.maxLength === 'number' && Number.isFinite(propSchema.maxLength)
      ? propSchema.maxLength
      : undefined;

  const effectiveMin = Math.max(regexMin, schemaMin ?? 0);
  const effectiveMax =
    regexMax !== undefined && schemaMax !== undefined
      ? Math.min(regexMax, schemaMax)
      : (schemaMax ?? regexMax);

  let lengthClause: string | undefined;
  if (effectiveMin >= 1 && effectiveMax !== undefined) {
    lengthClause =
      effectiveMin === effectiveMax
        ? `be ${effectiveMin} characters`
        : `be ${effectiveMin} to ${effectiveMax} characters`;
  } else if (effectiveMin >= 2) {
    lengthClause = `be at least ${effectiveMin} characters`;
  } else if (effectiveMax !== undefined) {
    lengthClause = `be at most ${effectiveMax} characters`;
  }

  return lengthClause
    ? `must start with ${letterDesc}, contain only ${allowedChars}, and ${lengthClause}`
    : `must start with ${letterDesc} and contain only ${allowedChars}`;
}

function formatSingleError(
  err: ErrorObject,
  rootSchema: JsonSchema,
  body: Record<string, unknown>,
  rawErrors: ErrorObject[]
): ValidationIssue | null {
  const { field, flag, label } = resolveInstanceTarget(rootSchema, err.instancePath);

  if (err.keyword === 'required') {
    const missingProp = String((err.params as { missingProperty: string }).missingProperty);
    const fullField = err.instancePath ? `${field}.${missingProp}` : missingProp;
    if (!err.instancePath) {
      const missingFlag = `--${camelToKebab(missingProp)}`;
      return {
        field: fullField,
        flag: missingFlag,
        message: `Missing required option ${missingFlag}`,
      };
    }
    const parentSegments = splitInstancePath(err.instancePath);
    if (hasCliFlagForNestedProperty(rootSchema, parentSegments, missingProp)) {
      const missingFlag = `--${[...parentSegments, missingProp].map(camelToKebab).join('.')}`;
      return {
        field: fullField,
        flag: missingFlag,
        message: `Missing required option ${missingFlag}`,
      };
    }
    return {
      field: fullField,
      flag,
      message: `Missing required property "${missingProp}" in ${label}`,
    };
  }

  if (err.keyword === 'additionalProperties') {
    const extraProp = String((err.params as { additionalProperty: string }).additionalProperty);
    if (!err.instancePath) {
      const extraFlag = `--${camelToKebab(extraProp)}`;
      return {
        field: extraProp,
        flag: extraFlag,
        message: `Unknown parameter ${extraFlag}`,
      };
    }
    return {
      field: `${field}.${extraProp}`,
      flag,
      message: `Unknown property "${extraProp}" in ${label}`,
    };
  }

  if (err.keyword === 'enum') {
    const allowed = (err.params as { allowedValues: unknown[] }).allowedValues;
    const truncated = allowed.length > MAX_ENUM_VALUES_SHOWN;
    const preview = truncated
      ? `${allowed
          .slice(0, 10)
          .map(v => JSON.stringify(v))
          .join(', ')} ... (${allowed.length} allowed)`
      : allowed.map(v => JSON.stringify(v)).join(', ');
    return {
      field,
      flag,
      message: `Invalid value for ${label}. Allowed values: ${preview}`,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  if (err.keyword === 'const') {
    const allowed = (err.params as { allowedValue: unknown }).allowedValue;
    return {
      field,
      flag,
      message: `${label} must equal ${JSON.stringify(allowed)}`,
    };
  }

  if (
    err.keyword === 'minimum' ||
    err.keyword === 'maximum' ||
    err.keyword === 'exclusiveMinimum' ||
    err.keyword === 'exclusiveMaximum'
  ) {
    const limit = (err.params as { limit: number }).limit;
    const cleaned = stripSentinelBound(limit);
    const cmp = (err.params as { comparison: string }).comparison;
    return {
      field,
      flag,
      message:
        cleaned !== undefined
          ? `${label} must be ${cmp} ${cleaned}`
          : `${label} is out of valid numeric range`,
    };
  }

  if (err.keyword === 'minLength' || err.keyword === 'maxLength') {
    const propSchema = lookupPropertySchema(rootSchema, err.instancePath, body);
    const hasSchemaBound =
      err.keyword === 'minLength'
        ? typeof propSchema?.minLength === 'number'
        : typeof propSchema?.maxLength === 'number';
    if (
      hasSchemaBound &&
      rawErrors.some(other => {
        if (other.instancePath !== err.instancePath || other.keyword !== 'pattern') {
          return false;
        }
        const pat = (other.params as { pattern?: string }).pattern;
        return Boolean(describeIdentifierPattern(pat, propSchema));
      })
    ) {
      return null;
    }
    const limit = (err.params as { limit: number }).limit;
    const verb = err.keyword === 'minLength' ? 'at least' : 'at most';
    return {
      field,
      flag,
      message: `${label} must be ${verb} ${limit} characters`,
    };
  }

  if (err.keyword === 'minItems' || err.keyword === 'maxItems') {
    const limit = (err.params as { limit: number }).limit;
    const verb = err.keyword === 'minItems' ? 'at least' : 'at most';
    return {
      field,
      flag,
      message: `${label} must have ${verb} ${limit} item(s)`,
    };
  }

  if (err.keyword === 'type') {
    const expected = String((err.params as { type: string }).type);
    return {
      field,
      flag,
      message: `${label} must be of type ${expected}`,
    };
  }

  if (err.keyword === 'anyOf' || err.keyword === 'oneOf') {
    const propSchema = lookupPropertySchema(rootSchema, err.instancePath, body);
    const mediaType = detectMediaType(propSchema);
    if (mediaType) {
      const valueAtPath = lookupValueAtPath(body, err.instancePath);
      if (Array.isArray(valueAtPath)) {
        const childPrefix = `${err.instancePath}/`;
        const hasMoreSpecificArrayError = rawErrors.some(
          other =>
            other.instancePath.startsWith(childPrefix) ||
            (other.instancePath === err.instancePath &&
              (other.keyword === 'minItems' || other.keyword === 'maxItems'))
        );
        if (hasMoreSpecificArrayError) {
          return null;
        }
      }
      return {
        field,
        flag,
        message: `${label} must be a valid ${mediaType} HTTPS URL, runway:// URI, data URI, or local file path`,
      };
    }

    // Check scalar union (e.g. duration: integer(4..30) | "auto")
    if (propSchema?.anyOf) {
      const numBranch = propSchema.anyOf.find(b => b.type === 'integer' || b.type === 'number');
      const lits = propSchema.anyOf
        .map(b => b.const)
        .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number');
      if (numBranch && lits.length > 0) {
        const min = stripSentinelBound(numBranch.minimum);
        const max = stripSentinelBound(numBranch.maximum);
        const range = min !== undefined && max !== undefined ? ` (${min}..${max})` : '';
        return {
          field,
          flag,
          message: `${label} must be an ${numBranch.type}${range} or one of: ${lits.map(v => JSON.stringify(v)).join(', ')}`,
        };
      }
    }

    return {
      field,
      flag,
      message: `${label} does not match any allowed schema variant`,
    };
  }

  if (err.keyword === 'format') {
    const fmt = String((err.params as { format?: string }).format ?? '');
    if (fmt === 'uuid') {
      const valueSuffix = formatValueSuffix(lookupValueAtPath(body, err.instancePath));
      return {
        field,
        flag,
        message: `${label}${valueSuffix} must be a valid UUID (e.g. ${EXAMPLE_UUID})`,
      };
    }
  }

  if (err.keyword === 'pattern') {
    const propSchema = lookupPropertySchema(rootSchema, err.instancePath, body);
    const hasParentUnionError = rawErrors.some(
      other =>
        other.instancePath === err.instancePath &&
        (other.keyword === 'anyOf' || other.keyword === 'oneOf')
    );
    if (detectMediaType(propSchema) && hasParentUnionError) {
      // Handled by the parent anyOf/oneOf error cleanly
      return null;
    }
    const pattern = (err.params as { pattern?: string }).pattern;
    if (isUuidPattern(pattern)) {
      const hasUuidFormatError = rawErrors.some(
        other =>
          other.instancePath === err.instancePath &&
          other.keyword === 'format' &&
          (other.params as { format?: string }).format === 'uuid'
      );
      if (hasUuidFormatError) {
        return null;
      }
      const valueSuffix = formatValueSuffix(lookupValueAtPath(body, err.instancePath));
      return {
        field,
        flag,
        message: `${label}${valueSuffix} must be a valid UUID (e.g. ${EXAMPLE_UUID})`,
      };
    }
    const identifierDesc = describeIdentifierPattern(pattern, propSchema);
    if (identifierDesc) {
      const valueSuffix = formatValueSuffix(lookupValueAtPath(body, err.instancePath));
      return {
        field,
        flag,
        message: `${label}${valueSuffix} is invalid: ${identifierDesc}`,
      };
    }
    return {
      field,
      flag,
      message: `${label} ${err.message ?? 'does not match required format'}`,
    };
  }

  return {
    field,
    flag,
    message: `${label} ${err.message ?? 'is invalid'}`,
  };
}

export function validateRequestBody(
  body: Record<string, unknown>,
  schema: JsonSchema
): ValidationResult {
  const validate = getValidator(schema);
  if ((validate as { $async?: boolean }).$async) {
    throw new Error('Async JSON Schemas ($async) are not supported by validateRequestBody');
  }
  const valid = validate(body);
  if (typeof valid !== 'boolean') {
    void Promise.resolve(valid).catch(() => {});
    throw new Error('Async JSON Schemas ($async) are not supported by validateRequestBody');
  }
  if (valid) {
    return { valid: true, issues: [] };
  }

  const rawErrors = validate.errors ?? [];

  // Filter out errors from non-selected branches of discriminated object unions
  // (e.g. Act-Two `character` with `{ type: "image", uri: "http://bad" }` should not
  // report `--character.type must equal "video"` from the non-matching video branch).
  // Scope exclusions by instancePath so array items sharing a union schema do not
  // cross-exclude each other's selected branches.
  const excludedBranches: Array<{ instancePath: string; schemaPrefix: string }> = [];
  const discriminatedUnionParents = new Set<string>();
  for (const err of rawErrors) {
    if (err.keyword !== 'anyOf' && err.keyword !== 'oneOf') {
      continue;
    }
    const propSchema = lookupPropertySchema(schema, err.instancePath, body);
    const branches = propSchema?.[err.keyword];
    const valueAtPath = lookupValueAtPath(body, err.instancePath);
    if (
      !branches ||
      !valueAtPath ||
      typeof valueAtPath !== 'object' ||
      Array.isArray(valueAtPath)
    ) {
      continue;
    }
    const valObj = valueAtPath as Record<string, unknown>;
    const matchedIndices: number[] = [];
    const mismatchedIndices: number[] = [];
    branches.forEach((branch, idx) => {
      const m = branchMatchesDiscriminators(branch, valObj);
      if (m === true) matchedIndices.push(idx);
      else if (m === false) mismatchedIndices.push(idx);
    });
    if (
      (matchedIndices.length > 0 && mismatchedIndices.length > 0) ||
      (branches.length === 1 && matchedIndices.length === 1)
    ) {
      discriminatedUnionParents.add(`${err.instancePath}::${err.schemaPath}`);
      for (const idx of mismatchedIndices) {
        excludedBranches.push({
          instancePath: err.instancePath,
          schemaPrefix: `${err.schemaPath}/${idx}/`,
        });
      }
    }
  }

  const isExcluded = (err: ErrorObject): boolean =>
    excludedBranches.some(
      ex =>
        (err.instancePath === ex.instancePath ||
          err.instancePath.startsWith(`${ex.instancePath}/`)) &&
        err.schemaPath.startsWith(ex.schemaPrefix)
    );

  const filteredErrors = rawErrors.filter(err => {
    if (isExcluded(err)) {
      return false;
    }
    if (discriminatedUnionParents.has(`${err.instancePath}::${err.schemaPath}`)) {
      // Drop the parent union wrapper error when specific child or matched-branch errors exist
      const childPrefix = `${err.instancePath}/`;
      const branchSchemaPrefix = `${err.schemaPath}/`;
      const hasMatchedChildError = rawErrors.some(
        other =>
          other !== err &&
          !isExcluded(other) &&
          (other.instancePath.startsWith(childPrefix) ||
            (other.instancePath === err.instancePath &&
              other.schemaPath.startsWith(branchSchemaPrefix)))
      );
      if (hasMatchedChildError) {
        return false;
      }
    }
    return true;
  });

  // Identify instancePaths that have a top-level anyOf/oneOf failure so we don't spam
  // sub-branch pattern/minLength/type errors for media URIs or scalar unions
  const unionFailurePaths = new Set<string>();
  const mediaUnionFailurePaths = new Set<string>();
  for (const err of filteredErrors) {
    if (err.keyword === 'anyOf' || err.keyword === 'oneOf') {
      const propSchema = lookupPropertySchema(schema, err.instancePath, body);
      const isMedia = Boolean(detectMediaType(propSchema));
      const isScalarUnion = Boolean(
        propSchema?.anyOf?.some(b => b.type === 'integer' || b.type === 'number') &&
          propSchema?.anyOf?.some(b => b.const !== undefined)
      );
      if (isMedia) {
        mediaUnionFailurePaths.add(err.instancePath);
      }
      if (isMedia || isScalarUnion) {
        unionFailurePaths.add(err.instancePath);
      }
    }
  }

  // When a media URI string matched a branch's scheme/format (no pattern/type/format failure
  // in that branch) and only violated maxLength/minLength (e.g. >2,048-char https:// URL),
  // surface the specific length limit instead of a generic scheme error.
  const isMatchedMediaLengthError = (err: ErrorObject): boolean => {
    if (
      !mediaUnionFailurePaths.has(err.instancePath) ||
      (err.keyword !== 'maxLength' && err.keyword !== 'minLength')
    ) {
      return false;
    }
    const valueAtPath = lookupValueAtPath(body, err.instancePath);
    if (typeof valueAtPath !== 'string') {
      return false;
    }
    const lastSlash = err.schemaPath.lastIndexOf('/');
    const branchPrefix = lastSlash >= 0 ? err.schemaPath.slice(0, lastSlash + 1) : '';
    if (!branchPrefix) {
      return false;
    }
    const branchFailedSchemeOrType = filteredErrors.some(
      other =>
        other !== err &&
        other.instancePath === err.instancePath &&
        other.schemaPath.startsWith(branchPrefix) &&
        (other.keyword === 'pattern' || other.keyword === 'type' || other.keyword === 'format')
    );
    return !branchFailedSchemeOrType;
  };

  const matchedMediaLengthPaths = new Set<string>();
  for (const err of filteredErrors) {
    if (isMatchedMediaLengthError(err)) {
      matchedMediaLengthPaths.add(err.instancePath);
    }
  }

  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();

  for (const err of filteredErrors) {
    if (
      matchedMediaLengthPaths.has(err.instancePath) &&
      (err.keyword === 'anyOf' || err.keyword === 'oneOf')
    ) {
      continue;
    }
    if (
      unionFailurePaths.has(err.instancePath) &&
      err.keyword !== 'anyOf' &&
      err.keyword !== 'oneOf'
    ) {
      const valueAtPath = lookupValueAtPath(body, err.instancePath);
      const keepArrayBoundError =
        Array.isArray(valueAtPath) && (err.keyword === 'minItems' || err.keyword === 'maxItems');
      if (!keepArrayBoundError && !isMatchedMediaLengthError(err)) {
        continue;
      }
    }
    const formatted = formatSingleError(err, schema, body, filteredErrors);
    if (!formatted) {
      continue;
    }
    const dedupeKey = `${formatted.field}::${formatted.message}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      issues.push(formatted);
    }
  }

  return { valid: false, issues };
}

export function formatValidationErrors(issues: ValidationIssue[], modelName?: string): string {
  const header = modelName
    ? `Validation failed for model "${modelName}":`
    : 'Request validation failed:';
  const lines = [header];
  for (const issue of issues) {
    lines.push(`  - ${issue.message}`);
  }
  if (modelName && issues.some(issue => issue.truncated)) {
    lines.push(`Run \`runway models describe ${modelName} --json\` to see every allowed value.`);
  }
  return lines.join('\n');
}
