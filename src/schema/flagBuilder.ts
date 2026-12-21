import type {
  PublicCatalogEntry,
  PublicCatalogModelPrice,
  PublicCatalogModelPriceRate,
} from '../catalog/types.js';
import { endpointPathToSlug } from '../catalog/types.js';
import {
  type DiscriminatedObjectVariant,
  type FieldDescriptor,
  getSingleShorthandProperty,
} from './introspect.js';

export interface FlagDefinition {
  /** Primary CLI flag name without leading `--` (kebab-case or dot-path kebab-case). */
  flag: string;
  /** Alternative flag names without leading `--` (camelCase, singular media-array alias). */
  aliases: string[];
  /** Path into the request body object. */
  propertyPath: string[];
  /** Underlying field descriptor. */
  descriptor: FieldDescriptor;
  /** Whether this flag accepts multiple occurrences (accumulating into an array). */
  repeatable: boolean;
  /** Whether this is a nested dot-path child flag of an object property. */
  isDotPath: boolean;
  /** Value placeholder shown in `--help` (e.g. `<string>`, `<path|url>`). */
  valueHint?: string;
}

export function camelToKebab(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/_/g, '-')
    .toLowerCase();
}

function singularizeFlag(kebab: string): string | undefined {
  if (kebab === 'references') return 'reference';
  if (kebab.endsWith('ies') && kebab.length > 4) return `${kebab.slice(0, -3)}y`;
  if (kebab.endsWith('s') && !kebab.endsWith('ss') && kebab.length > 3) {
    return kebab.slice(0, -1);
  }
  return undefined;
}

function buildValueHint(field: FieldDescriptor): string | undefined {
  switch (field.kind) {
    case 'boolean':
      return undefined;
    case 'integer':
      return '<int>';
    case 'number':
      return '<number>';
    case 'scalar-union':
      return field.literals?.length ? `<number|${field.literals.join('|')}>` : '<value>';
    case 'media':
      return `<${field.mediaType ?? 'media'}-path|url>`;
    case 'media-or-array':
      return field.positions?.length
        ? `<[pos=]<${field.mediaType ?? 'media'}-path|url>>`
        : `<${field.mediaType ?? 'media'}-path|url>`;
    case 'media-array':
      return `<${field.mediaType ?? 'media'}-path|url>`;
    case 'media-object': {
      const types = field.mediaTypes?.join('|') ?? 'media';
      return `<[${types}=]<path|url>|json>`;
    }
    case 'discriminated-object':
      return '<value|json>';
    case 'object':
    case 'array':
    case 'json':
      return '<json>';
    case 'string':
      if (field.enumValues?.length) return '<choice>';
      if (field.schema.format === 'uuid') return '<uuid>';
      return '<string>';
  }
}

export function buildFlagsFromFields(fields: FieldDescriptor[]): FlagDefinition[] {
  const flags: FlagDefinition[] = [];
  const usedNames = new Set<string>();

  const registerNames = (primary: string, candidates: string[]): string[] => {
    usedNames.add(primary);
    const aliases: string[] = [];
    for (const candidate of candidates) {
      if (candidate !== primary && !usedNames.has(candidate)) {
        usedNames.add(candidate);
        aliases.push(candidate);
      }
    }
    return aliases;
  };

  // Pre-reserve all primary kebab-case names so singular aliases never collide with a real field
  for (const field of fields) {
    usedNames.add(camelToKebab(field.name));
  }

  for (const field of fields) {
    const primary = camelToKebab(field.name);
    const candidateAliases: string[] = [];
    if (field.name !== primary) {
      candidateAliases.push(field.name);
    }
    if (field.kind === 'media-array' || field.kind === 'media-or-array') {
      const singular = singularizeFlag(primary);
      if (singular) {
        candidateAliases.push(singular);
        const camelSingular = singularizeFlag(field.name);
        if (camelSingular && camelSingular !== singular) {
          candidateAliases.push(camelSingular);
        }
      }
    }

    const aliases = registerNames(primary, candidateAliases);
    const repeatable =
      field.kind === 'media-array' || field.kind === 'media-or-array' || field.kind === 'array';

    flags.push({
      flag: primary,
      aliases,
      propertyPath: field.path,
      descriptor: field,
      repeatable,
      isDotPath: false,
      valueHint: buildValueHint(field),
    });

    // Also expose dot-notation flags for nested object and discriminated union properties
    if ((field.kind === 'object' || field.kind === 'discriminated-object') && field.children) {
      const addChildren = (children: FieldDescriptor[], prefixKebab: string, prefixRaw: string) => {
        for (const child of children) {
          const childKebab = `${prefixKebab}.${camelToKebab(child.name)}`;
          const childRaw = `${prefixRaw}.${child.name}`;
          const childAliases = registerNames(childKebab, childRaw !== childKebab ? [childRaw] : []);
          flags.push({
            flag: childKebab,
            aliases: childAliases,
            propertyPath: child.path,
            descriptor: child,
            repeatable:
              child.kind === 'media-array' ||
              child.kind === 'media-or-array' ||
              child.kind === 'array',
            isDotPath: true,
            valueHint: buildValueHint(child),
          });
          if (
            (child.kind === 'object' || child.kind === 'discriminated-object') &&
            child.children
          ) {
            addChildren(child.children, childKebab, childRaw);
          }
        }
      };
      addChildren(field.children, primary, field.name);
    }
  }

  return flags;
}

export function buildFlagLookup(flags: FlagDefinition[]): Map<string, FlagDefinition> {
  const lookup = new Map<string, FlagDefinition>();
  for (const def of flags) {
    lookup.set(def.flag, def);
    for (const alias of def.aliases) {
      lookup.set(alias, def);
    }
  }
  return lookup;
}

export function formatBounds(field: FieldDescriptor): string | undefined {
  const parts: string[] = [];
  if (field.minimum !== undefined && field.maximum !== undefined) {
    parts.push(`${field.minimum}..${field.maximum}`);
  } else if (field.minimum !== undefined) {
    parts.push(`>= ${field.minimum}`);
  } else if (field.maximum !== undefined) {
    parts.push(`<= ${field.maximum}`);
  }
  if (field.exclusiveMinimum !== undefined) {
    parts.push(`> ${field.exclusiveMinimum}`);
  }
  if (field.exclusiveMaximum !== undefined) {
    parts.push(`< ${field.exclusiveMaximum}`);
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function formatCompactChildValue(child: FieldDescriptor): string {
  if (child.constValue !== undefined) {
    return JSON.stringify(child.constValue);
  }
  if (child.enumValues && child.enumValues.length > 0) {
    const preview =
      child.enumValues.length <= 4
        ? child.enumValues.join('|')
        : `${child.enumValues.slice(0, 3).join('|')}|... (${child.enumValues.length})`;
    return preview;
  }
  if (child.kind === 'integer' || child.kind === 'number') {
    return `<${child.kind}>`;
  }
  if (child.kind === 'boolean') {
    return '<boolean>';
  }
  if (child.kind === 'string' && child.schema.format === 'uuid') {
    return '<uuid>';
  }
  return `<${child.kind === 'string' ? 'string' : child.kind}>`;
}

function formatVariantShape(variant: DiscriminatedObjectVariant): string {
  const parts: string[] = [
    `${JSON.stringify(variant.discriminatorKey)}:${JSON.stringify(variant.discriminatorValue)}`,
  ];
  for (const child of variant.children) {
    if (child.name === variant.discriminatorKey) {
      continue;
    }
    const opt = child.required ? '' : '?';
    parts.push(`${JSON.stringify(child.name)}${opt}:${formatCompactChildValue(child)}`);
  }
  return `{${parts.join(',')}}`;
}

function sampleChildValue(child: FieldDescriptor): unknown {
  if (child.constValue !== undefined) return child.constValue;
  if (child.enumValues && child.enumValues.length > 0) return child.enumValues[0];
  if (child.kind === 'integer' || child.kind === 'number') return child.minimum ?? 1;
  if (child.kind === 'boolean') return true;
  if (child.schema.format === 'uuid') return '<uuid>';
  return `<${camelToKebab(child.name)}>`;
}

function formatDiscriminatedObjectExamples(def: FlagDefinition): string | undefined {
  const variants = def.descriptor.objectVariants;
  if (!variants || variants.length === 0) {
    return undefined;
  }

  const examples: string[] = [];

  // 1. Bare shorthand example when an unambiguous enum/const value exists
  const valueCounts = new Map<string, number>();
  for (const v of variants) {
    const prop = getSingleShorthandProperty(v);
    const vals = prop?.enumValues ?? (prop?.constValue !== undefined ? [prop.constValue] : []);
    for (const val of vals) {
      const key = String(val);
      valueCounts.set(key, (valueCounts.get(key) ?? 0) + 1);
    }
  }
  let bareExample: string | undefined;
  for (const v of variants) {
    const prop = getSingleShorthandProperty(v);
    const vals = prop?.enumValues ?? (prop?.constValue !== undefined ? [prop.constValue] : []);
    const uniqueVal = vals.find(val => valueCounts.get(String(val)) === 1);
    if (uniqueVal !== undefined) {
      bareExample = `--${def.flag} ${String(uniqueVal)}`;
      break;
    }
  }
  if (bareExample) {
    examples.push(bareExample);
  }

  // 2. Dot-path example for the first variant-unique property
  const childVariantCounts = new Map<string, number>();
  for (const v of variants) {
    for (const c of v.children) {
      if (c.name !== v.discriminatorKey) {
        childVariantCounts.set(c.name, (childVariantCounts.get(c.name) ?? 0) + 1);
      }
    }
  }
  for (const v of variants) {
    const uniqueChild = v.children.find(
      c => c.name !== v.discriminatorKey && childVariantCounts.get(c.name) === 1
    );
    if (uniqueChild) {
      examples.push(
        `--${def.flag}.${camelToKebab(uniqueChild.name)} ${String(sampleChildValue(uniqueChild))}`
      );
      break;
    }
  }

  // 3. `<discriminator>=<value>` shorthand example for another variant (or first variant)
  const shorthandVariant =
    variants.find(
      (v, idx) => (idx > 0 || !bareExample) && getSingleShorthandProperty(v) !== undefined
    ) ?? variants.find(v => getSingleShorthandProperty(v) !== undefined);
  if (shorthandVariant) {
    const prop = getSingleShorthandProperty(shorthandVariant)!;
    examples.push(
      `--${def.flag} ${shorthandVariant.discriminatorValue}=${String(sampleChildValue(prop))}`
    );
  }

  // 4. JSON example for the first variant
  const first = variants[0]!;
  const jsonObj: Record<string, unknown> = { ...first.constFields };
  for (const reqKey of first.requiredKeys) {
    const child = first.children.find(c => c.name === reqKey);
    if (child) {
      jsonObj[reqKey] = sampleChildValue(child);
    }
  }
  examples.push(`--${def.flag} '${JSON.stringify(jsonObj)}'`);

  return `Examples: ${examples.join('  |  ')}`;
}

export function formatFieldTypeSummary(field: FieldDescriptor): string {
  const withNullable = (summary: string): string =>
    field.nullable && !summary.includes('null') ? `${summary} | null` : summary;

  switch (field.kind) {
    case 'boolean':
      return withNullable('boolean');
    case 'integer':
    case 'number': {
      if (field.enumValues && field.enumValues.length > 0) {
        return withNullable(field.enumValues.join(' | '));
      }
      const bounds = formatBounds(field);
      return withNullable(bounds ? `${field.kind} (${bounds})` : field.kind);
    }
    case 'scalar-union': {
      const bounds = formatBounds(field);
      const numPart = bounds
        ? `${field.numericType ?? 'number'} (${bounds})`
        : (field.numericType ?? 'number');
      const lits = (field.literals ?? []).map(v => JSON.stringify(v)).join(' | ');
      return withNullable(lits ? `${numPart} | ${lits}` : numPart);
    }
    case 'media':
      return withNullable(`${field.mediaType ?? 'media'} (URL, runway://, data:, or local file)`);
    case 'media-or-array': {
      const media = field.mediaType ?? 'media';
      const posNote = field.positions?.length
        ? `; repeatable with ${field.positions.join('|')}=<path>`
        : '; repeatable';
      const maxNote = field.maxItems !== undefined ? `, max ${field.maxItems}` : '';
      return withNullable(`${media} (URL or local file${posNote}${maxNote})`);
    }
    case 'media-array': {
      const media = field.mediaTypes?.join('|') ?? field.mediaType ?? 'media';
      const maxNote = field.maxItems !== undefined ? `, max ${field.maxItems}` : '';
      return withNullable(`${media}[] (repeatable URL or local file${maxNote})`);
    }
    case 'media-object': {
      const types = field.mediaTypes?.join('|') ?? 'media';
      return withNullable(
        `${types} object (e.g. ${field.mediaTypes?.[0] ?? 'image'}=<path> or JSON)`
      );
    }
    case 'discriminated-object': {
      const shapes = (field.objectVariants ?? []).map(formatVariantShape);
      return withNullable(
        shapes.length > 0 ? shapes.join(' | ') : 'object (JSON or dot-path flags)'
      );
    }
    case 'object':
      return withNullable('object (JSON or dot-path flags)');
    case 'array': {
      const maxNote = field.maxItems !== undefined ? `, max ${field.maxItems}` : '';
      return withNullable(`array (JSON${maxNote})`);
    }
    case 'string': {
      if (field.enumValues && field.enumValues.length > 0) {
        const choices =
          field.enumValues.length <= 24
            ? field.enumValues.join(' | ')
            : `${field.enumValues.slice(0, 6).join(' | ')} | ... (${field.enumValues.length} choices)`;
        return withNullable(
          field.allowCustomString ? `enum: ${choices} | <custom string>` : `enum: ${choices}`
        );
      }
      const lenParts: string[] = [];
      if (field.minLength !== undefined && field.maxLength !== undefined) {
        lenParts.push(`${field.minLength}..${field.maxLength} chars`);
      } else if (field.maxLength !== undefined) {
        lenParts.push(`max ${field.maxLength} chars`);
      }
      return withNullable(lenParts.length > 0 ? `string (${lenParts.join(', ')})` : 'string');
    }
    case 'json':
      if (field.acceptedTypes && field.acceptedTypes.length > 0) {
        return field.acceptedTypes.join(' | ');
      }
      return withNullable('json');
  }
}

export function formatCreditAmount(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  if (Number.isInteger(value)) {
    return String(value);
  }
  const rounded = Number(value.toFixed(2));
  if (value !== 0 && rounded === 0) {
    return Number(value.toPrecision(2)).toString();
  }
  return rounded.toString();
}

export function extractValidPriceRates(
  price: PublicCatalogModelPrice
): PublicCatalogModelPriceRate[] {
  if (!Array.isArray(price.rates)) {
    return [];
  }
  return price.rates.filter(
    (r): r is PublicCatalogModelPriceRate =>
      Boolean(r) &&
      typeof r === 'object' &&
      typeof r.credits === 'number' &&
      Number.isFinite(r.credits)
  );
}

function formatRateCondition(rate: PublicCatalogModelPriceRate): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(rate)) {
    if (key === 'credits' || value === undefined || value === null) {
      continue;
    }
    if (typeof value === 'boolean') {
      parts.push(value ? key : `no ${key}`);
    } else {
      parts.push(`${key}: ${String(value)}`);
    }
  }
  return parts.join(', ');
}

const PER_ITEM_BILLING_UNITS = new Set([
  'credits_per_image',
  'credits_per_mesh',
  'credits_per_frame',
]);

export function isPerItemBillingUnit(unit: string): boolean {
  return PER_ITEM_BILLING_UNITS.has(unit);
}

export function formatPriceLine(price: PublicCatalogEntry['price']): string | undefined {
  if (!price || typeof price.credits !== 'number' || !Number.isFinite(price.credits)) {
    return undefined;
  }
  const unitLabels: Record<string, string> = {
    credits_per_second: 'credits / sec',
    credits_per_image: 'credits / image',
    credits_per_mesh: 'credits / mesh',
    credits_per_frame: 'credits / frame',
    credits_per_input_character: 'credits / input char',
    credits_per_output_second: 'credits / output sec',
    credits_per_input_second: 'credits / input sec',
  };
  const label = unitLabels[price.unit] ?? price.unit;
  const perCharge =
    price.unitsPerCharge && price.unitsPerCharge > 1 ? ` (per ${price.unitsPerCharge})` : '';
  const validRates = extractValidPriceRates(price);
  const perItem = isPerItemBillingUnit(price.unit);
  const hasDistinctDefault =
    typeof price.defaultCredits === 'number' &&
    Number.isFinite(price.defaultCredits) &&
    price.defaultCredits !== price.credits;

  const modifiers: string[] = [];
  if (
    typeof price.minimumCredits === 'number' &&
    Number.isFinite(price.minimumCredits) &&
    price.minimumCredits > 0
  ) {
    modifiers.push(`min ${formatCreditAmount(price.minimumCredits)} credits`);
  }
  if (
    typeof price.maximumCredits === 'number' &&
    Number.isFinite(price.maximumCredits) &&
    price.maximumCredits > 0
  ) {
    modifiers.push(`max ${formatCreditAmount(price.maximumCredits)} credits`);
  }

  let core: string;
  if (validRates.length > 0) {
    const rateParts = validRates.map(rate => {
      const cond = formatRateCondition(rate);
      const amt = `${formatCreditAmount(rate.credits)} ${label}${perCharge}`;
      return cond ? `${amt} (${cond})` : amt;
    });
    core = rateParts.join(', ');
    if (hasDistinctDefault) {
      if (perItem) {
        core += ` (default ${formatCreditAmount(price.defaultCredits!)}; base ${formatCreditAmount(price.credits)})`;
      } else {
        modifiers.push(`default run ${formatCreditAmount(price.defaultCredits!)} credits`);
      }
    }
  } else if (hasDistinctDefault && perItem) {
    core = `${formatCreditAmount(price.defaultCredits!)} ${label}${perCharge} (default; base ${formatCreditAmount(price.credits)})`;
  } else {
    core = `${formatCreditAmount(price.credits)} ${label}${perCharge}`;
    if (hasDistinctDefault) {
      modifiers.push(`default run ${formatCreditAmount(price.defaultCredits!)} credits`);
    }
  }

  return modifiers.length > 0 ? `${core} (${modifiers.join(', ')})` : core;
}

function truncateDescription(text: string | undefined, maxLen = 120): string {
  if (!text) return '';
  const firstLine = text.split('\n')[0]?.trim() ?? '';
  if (firstLine.length <= maxLen) return firstLine;
  const cut = firstLine.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  const prefix = lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${prefix.replace(/[.,;:\s]+$/, '')}...`;
}

export function formatGenerateCliOptionLines(opts?: {
  padWidth?: number;
  helpDescription?: string;
  modelHasFormat?: boolean;
}): string[] {
  const padWidth = opts?.padWidth ?? 34;
  const formatDesc = opts?.modelHasFormat
    ? 'CLI output format (pass before "generate" on this model, or use --json)'
    : 'Output format: text or json (default: text on TTY, json when piped)';
  const entries: ReadonlyArray<[string, string]> = [
    ['--model <name>', 'Model requestName (required)'],
    ['--input <file|->', 'Load base JSON request body from file or stdin'],
    ['--param <key=value>', 'Set arbitrary/nested JSON parameter (repeatable)'],
    ['-o, --output <path>', 'Download outputs to file or directory'],
    ['--no-wait', 'Submit task and print task ID without polling'],
    ['--timeout <seconds>', 'Max wait time in seconds (default: 600)'],
    ['--tag <tag>', 'Usage tag sent via X-Runway-Tags (repeatable)'],
    ['--dry-run', 'Validate and print request body without submitting'],
    ['--no-validate', 'Skip local JSON Schema validation'],
    ['--format <text|json>', formatDesc],
    ['--json', 'Machine-readable JSON output on stdout'],
    ['-q, --quiet', 'Suppress spinners, progress, and notices on stderr'],
    ['--debug', 'Print verbose HTTP/cache diagnostics to stderr'],
    ['--profile <name>', 'Auth profile to use (overrides RUNWAYML_API_SECRET and RUNWAY_PROFILE)'],
    ['-h, --help', opts?.helpDescription ?? 'Show help'],
  ];
  return entries.map(([flag, desc]) => {
    const pad = flag.length < padWidth ? ' '.repeat(padWidth - flag.length) : '  ';
    return `  ${flag}${pad}${desc}`;
  });
}

export function formatModelHelp(opts: {
  endpointPath: string;
  modelName: string;
  displayName?: string;
  entry: PublicCatalogEntry;
  flags: FlagDefinition[];
}): string {
  const slug = endpointPathToSlug(opts.endpointPath);
  const lines: string[] = [];

  lines.push(`Usage: runway generate ${slug} --model ${opts.modelName} [options]`);
  if (opts.displayName && opts.displayName !== opts.modelName) {
    lines.push(`Model: ${opts.displayName} (${opts.modelName}) on ${opts.endpointPath}`);
  } else {
    lines.push(`Model: ${opts.modelName} on ${opts.endpointPath}`);
  }
  const priceLine = formatPriceLine(opts.entry.price);
  if (priceLine) {
    lines.push(`Price: ${priceLine}`);
  }

  const requiredFlags = opts.flags.filter(f => !f.isDotPath && f.descriptor.required);
  const optionalFlags = opts.flags.filter(f => !f.isDotPath && !f.descriptor.required);
  const nestedFlags = opts.flags.filter(f => f.isDotPath);

  const renderFlagRow = (def: FlagDefinition): string => {
    const label =
      def.descriptor.kind === 'boolean'
        ? `--${def.flag} / --no-${def.flag}`
        : `--${def.flag}${def.valueHint ? ` ${def.valueHint}` : ''}`;
    const typeSummary = formatFieldTypeSummary(def.descriptor);
    const meta: string[] = [typeSummary];
    if (def.descriptor.defaultValue !== undefined) {
      meta.push(`default: ${JSON.stringify(def.descriptor.defaultValue)}`);
    }
    if (def.descriptor.variantValues && def.descriptor.variantValues.length > 0) {
      meta.push(`variant: ${def.descriptor.variantValues.join(' | ')}`);
    }
    if (def.descriptor.deprecated) {
      meta.push('deprecated');
    }
    const desc = truncateDescription(def.descriptor.description, 120);
    const pad = label.length < 34 ? ' '.repeat(34 - label.length) : '  ';
    const baseLine = `  ${label}${pad}${meta.join(' | ')}`;
    const extraLines: string[] = [];
    if (desc) {
      extraLines.push(`${' '.repeat(36)}${desc}`);
    }
    if (def.descriptor.kind === 'discriminated-object') {
      const exampleLine = formatDiscriminatedObjectExamples(def);
      if (exampleLine) {
        extraLines.push(`${' '.repeat(36)}${exampleLine}`);
      }
    }
    return extraLines.length > 0 ? `${baseLine}\n${extraLines.join('\n')}` : baseLine;
  };

  if (requiredFlags.length > 0) {
    lines.push('');
    lines.push('Required Model Options:');
    for (const f of requiredFlags) {
      lines.push(renderFlagRow(f));
    }
  }

  if (optionalFlags.length > 0) {
    lines.push('');
    lines.push('Optional Model Options:');
    for (const f of optionalFlags) {
      lines.push(renderFlagRow(f));
    }
  }

  if (nestedFlags.length > 0) {
    lines.push('');
    lines.push('Nested Dot-Path Options:');
    for (const f of nestedFlags) {
      lines.push(renderFlagRow(f));
    }
  }

  const modelHasFormat = opts.flags.some(f => !f.isDotPath && f.flag === 'format');

  lines.push('');
  lines.push('CLI Options:');
  lines.push(
    ...formatGenerateCliOptionLines({
      padWidth: 34,
      helpDescription: 'Show this model-specific help',
      modelHasFormat,
    })
  );

  return lines.join('\n');
}
