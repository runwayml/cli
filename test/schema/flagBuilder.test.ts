import { describe, expect, it } from 'vitest';
import type { JsonSchema } from '../../src/catalog/types.js';
import { formatPrice } from '../../src/output/format.js';
import {
  buildFlagLookup,
  buildFlagsFromFields,
  camelToKebab,
  formatCreditAmount,
  formatFieldTypeSummary,
  formatModelHelp,
  formatPriceLine,
} from '../../src/schema/flagBuilder.js';
import { introspectSchema } from '../../src/schema/introspect.js';
import { realSchemas } from '../helpers.js';

describe('schema/flagBuilder', () => {
  it('converts camelCase and snake_case to kebab-case', () => {
    expect(camelToKebab('promptText')).toBe('prompt-text');
    expect(camelToKebab('outputFormat')).toBe('output-format');
    expect(camelToKebab('cfgScale')).toBe('cfg-scale');
    expect(camelToKebab('publicFigureThreshold')).toBe('public-figure-threshold');
    expect(camelToKebab('proresProfile')).toBe('prores-profile');
  });

  it('creates kebab-case primaries, camelCase aliases, singular media aliases, and nested dot-paths', () => {
    const fields = introspectSchema(realSchemas['image_to_video::klingO3_4k']!);
    const flags = buildFlagsFromFields(fields);
    const lookup = buildFlagLookup(flags);

    expect(lookup.get('prompt-text')?.descriptor.name).toBe('promptText');
    expect(lookup.get('promptText')?.descriptor.name).toBe('promptText');

    // Singular alias for plural `references`
    expect(lookup.get('references')?.descriptor.name).toBe('references');
    expect(lookup.get('reference')?.descriptor.name).toBe('references');

    // Nested dot-path flags for providerSettings
    const shotType = lookup.get('provider-settings.shot-type');
    expect(shotType).toBeDefined();
    expect(shotType?.isDotPath).toBe(true);
    expect(shotType?.propertyPath).toEqual(['providerSettings', 'shotType']);
    expect(lookup.get('providerSettings.shotType')).toBe(shotType);
  });

  it('renders dynamic model help with pricing, choices, bounds, and no MAX_SAFE_INTEGER sentinels', () => {
    const dubFields = introspectSchema(realSchemas['voice_dubbing::eleven_voice_dubbing']!);
    const dubFlags = buildFlagsFromFields(dubFields);
    const dubHelp = formatModelHelp({
      endpointPath: '/v1/voice_dubbing',
      modelName: 'eleven_voice_dubbing',
      displayName: 'ElevenLabs Voice Dubbing',
      entry: {
        path: '/v1/voice_dubbing',
        requestName: 'eleven_voice_dubbing',
        state: 'available',
        price: { unit: 'credits_per_input_second', credits: 2 },
        inputSchema: realSchemas['voice_dubbing::eleven_voice_dubbing'],
      },
      flags: dubFlags,
    });

    expect(dubHelp).toContain('Usage: runway generate voice-dubbing --model eleven_voice_dubbing');
    expect(dubHelp).toContain('Price: 2 credits / input sec');
    expect(dubHelp).toContain('--num-speakers');
    expect(dubHelp).not.toContain(String(Number.MAX_SAFE_INTEGER));

    const seedFields = introspectSchema(realSchemas['image_to_video::seedance2_5']!);
    const seedFlags = buildFlagsFromFields(seedFields);
    const seedHelp = formatModelHelp({
      endpointPath: '/v1/image_to_video',
      modelName: 'seedance2_5',
      entry: {
        path: '/v1/image_to_video',
        requestName: 'seedance2_5',
        state: 'available',
        price: { unit: 'credits_per_second', credits: 10 },
        inputSchema: realSchemas['image_to_video::seedance2_5'],
      },
      flags: seedFlags,
    });

    expect(seedHelp).toContain('integer (4..30) | "auto"');
    expect(seedHelp).toContain('--audio / --no-audio');
    expect(seedHelp).toContain('--reference-audio');
  });

  it('formats numeric literal unions as choices (5 | 10) and enum | string unions with <custom string>', () => {
    const schema = {
      type: 'object',
      properties: {
        duration: {
          anyOf: [
            { type: 'number', const: 5 },
            { type: 'number', const: 10 },
          ],
        },
        ratio: {
          anyOf: [{ type: 'string', enum: ['1280:720', '720:1280'] }, { type: 'string' }],
        },
      },
    };
    const fields = introspectSchema(schema);
    const flags = buildFlagsFromFields(fields);
    const help = formatModelHelp({
      endpointPath: '/v1/image_to_video',
      modelName: 'test_model',
      entry: { path: '/v1/image_to_video', requestName: 'test_model', state: 'available' },
      flags,
    });
    expect(help).toContain('5 | 10');
    expect(help).not.toContain('number | 5 | 10');
    expect(help).toContain('enum: 1280:720 | 720:1280 | <custom string>');
  });

  it('formats JSON Schema type arrays (string | null) and displays full Wan 3 keyframe ratios', () => {
    const nullableFields = introspectSchema({
      type: 'object',
      properties: {
        subtitle: { type: ['string', 'null'] },
        seedOrLabel: { type: ['string', 'number'] },
      },
    });
    const subtitle = nullableFields.find(f => f.name === 'subtitle')!;
    expect(subtitle.kind).toBe('string');
    expect(subtitle.nullable).toBe(true);
    expect(formatFieldTypeSummary(subtitle)).toBe('string | null');

    const mixed = nullableFields.find(f => f.name === 'seedOrLabel')!;
    expect(formatFieldTypeSummary(mixed)).toBe('string | number');

    const wanFields = introspectSchema(realSchemas['image_to_video::wan3']!);
    const wanRatio = wanFields.find(f => f.name === 'ratio')!;
    const summary = formatFieldTypeSummary(wanRatio);
    expect(summary).toContain('auto_480p');
    expect(summary).toContain('auto_720p');
    expect(summary).toContain('auto_1080p');
  });

  it('formats float credits, conditional rates, defaultCredits, minimumCredits, and guards malformed rates (DEV-505)', () => {
    expect(formatCreditAmount(10)).toBe('10');
    expect(formatCreditAmount(0.32666666666666666)).toBe('0.33');
    expect(formatCreditAmount(0.5)).toBe('0.5');
    expect(formatCreditAmount(0.004)).toBe('0.004');

    const floatPrice = {
      unit: 'credits_per_output_second' as const,
      credits: 0.32666666666666666,
    };
    expect(formatPrice(floatPrice)).toBe('0.33 cr/out-s');
    expect(formatPriceLine(floatPrice)).toBe('0.33 credits / output sec');

    const ratePrice = {
      unit: 'credits_per_second' as const,
      credits: 10,
      rates: [
        { credits: 10, audio: false },
        { credits: 15, audio: true },
      ],
    };
    expect(formatPrice(ratePrice)).toBe('10-15 cr/s');
    expect(formatPriceLine(ratePrice)).toBe(
      '10 credits / sec (no audio), 15 credits / sec (audio)'
    );

    const defaultPrice = {
      unit: 'credits_per_mesh' as const,
      credits: 10,
      defaultCredits: 20,
    };
    expect(formatPrice(defaultPrice)).toBe('20 cr/mesh (base 10)');
    expect(formatPriceLine(defaultPrice)).toBe('20 credits / mesh (default; base 10)');

    const minPrice = {
      unit: 'credits_per_second' as const,
      credits: 5,
      minimumCredits: 15,
    };
    expect(formatPrice(minPrice)).toBe('5 cr/s (min 15)');
    expect(formatPriceLine(minPrice)).toBe('5 credits / sec (min 15 credits)');

    expect(
      formatPrice({
        unit: 'credits_per_second',
        credits: 8,
        rates: [
          null as unknown as { credits: number },
          { credits: Number.NaN },
          { credits: Number.POSITIVE_INFINITY },
        ],
      })
    ).toBe('8 cr/s');
    expect(formatPrice({ unit: 'credits_per_second', credits: Number.NaN })).toBe('-');
    expect(formatPriceLine({ unit: 'credits_per_second', credits: Number.NaN })).toBeUndefined();
  });

  it('includes --format, -q/--quiet, --debug, and --profile in model-specific --help (DEV-507)', () => {
    const fields = introspectSchema(realSchemas['text_to_image::gen4_image']!);
    const flags = buildFlagsFromFields(fields);
    const help = formatModelHelp({
      endpointPath: '/v1/text_to_image',
      modelName: 'gen4_image',
      entry: { path: '/v1/text_to_image', requestName: 'gen4_image', state: 'available' },
      flags,
    });
    expect(help).toContain('--format <text|json>');
    expect(help).toContain('-q, --quiet');
    expect(help).toContain('--debug');
    expect(help).toContain('--profile <name>');

    const formatModelFlags = buildFlagsFromFields(
      introspectSchema({
        type: 'object',
        properties: {
          promptText: { type: 'string' },
          format: { type: 'string', enum: ['mp3', 'wav', 'flac'] },
        },
      })
    );
    const formatHelp = formatModelHelp({
      endpointPath: '/v1/sound_effect',
      modelName: 'mirelo_sfx_2_0',
      entry: { path: '/v1/sound_effect', requestName: 'mirelo_sfx_2_0', state: 'available' },
      flags: formatModelFlags,
    });
    expect(formatHelp).toContain('pass before "generate" on this model');
  });

  it('renders rich --help with variant shapes, dot-path flags, and concrete examples for discriminated object unions (DEV-506)', () => {
    const ttsSchema: JsonSchema = {
      type: 'object',
      required: ['promptText', 'voice'],
      properties: {
        promptText: { type: 'string', description: 'Text to speak' },
        voice: {
          description: 'The voice to use for the generated speech.',
          oneOf: [
            {
              type: 'object',
              required: ['type', 'presetId'],
              properties: {
                type: { type: 'string', const: 'runway-preset' },
                presetId: {
                  type: 'string',
                  enum: ['Maya', 'Arjun', 'Serene', 'Bernard', 'Billy'],
                },
              },
            },
            {
              type: 'object',
              required: ['type', 'id'],
              properties: {
                type: { type: 'string', const: 'custom' },
                id: { type: 'string' },
              },
            },
          ],
        },
      },
    };
    const fields = introspectSchema(ttsSchema);
    const flags = buildFlagsFromFields(fields);
    const lookup = buildFlagLookup(flags);

    expect(lookup.get('voice.type')).toBeDefined();
    expect(lookup.get('voice.preset-id')).toBeDefined();
    expect(lookup.get('voice.presetId')).toBe(lookup.get('voice.preset-id'));
    expect(lookup.get('voice.id')).toBeDefined();

    const help = formatModelHelp({
      endpointPath: '/v1/text_to_speech',
      modelName: 'eleven_multilingual_v2',
      entry: {
        path: '/v1/text_to_speech',
        requestName: 'eleven_multilingual_v2',
        state: 'available',
      },
      flags,
    });
    expect(help).toContain('--voice <value|json>');
    expect(help).toContain('{"type":"runway-preset","presetId":Maya|Arjun|Serene|... (5)}');
    expect(help).toContain('{"type":"custom","id":<string>}');
    expect(help).toContain('--voice Maya');
    expect(help).toContain('--voice.preset-id Maya');
    expect(help).toContain('--voice custom=<id>');
    expect(help).toContain('Nested Dot-Path Options:');
    expect(help).toContain('--voice.preset-id <choice>');
    expect(help).toContain('variant: runway-preset');
    expect(help).toContain('--voice.id <string>');
    expect(help).toContain('variant: custom');
  });

  it('keeps rate-based defaultCredits out of per-second unit labels (DEV-512)', () => {
    const musicPrice = {
      unit: 'credits_per_output_second' as const,
      credits: 0.32666666666666666,
      minimumCredits: 1,
      defaultCredits: 10,
    };
    expect(formatPrice(musicPrice)).toBe('0.33 cr/out-s (min 1)');
    expect(formatPriceLine(musicPrice)).toBe(
      '0.33 credits / output sec (min 1 credits, default run 10 credits)'
    );

    const sfxPrice = {
      unit: 'credits_per_output_second' as const,
      credits: 1,
      minimumCredits: 1,
      defaultCredits: 30,
    };
    expect(formatPrice(sfxPrice)).toBe('1 cr/out-s (min 1)');
    expect(formatPriceLine(sfxPrice)).toBe(
      '1 credits / output sec (min 1 credits, default run 30 credits)'
    );

    // Per-item units (like Tripo3D H3.1 meshes) still lead with defaultCredits
    const meshPrice = {
      unit: 'credits_per_mesh' as const,
      credits: 10,
      maximumCredits: 50,
      defaultCredits: 20,
    };
    expect(formatPrice(meshPrice)).toBe('20 cr/mesh (base 10)');
    expect(formatPriceLine(meshPrice)).toBe(
      '20 credits / mesh (default; base 10) (max 50 credits)'
    );
  });

  it('renders single-branch discriminated voice help (DEV-513) and <uuid> hints (DEV-515)', () => {
    const stsSchema: JsonSchema = {
      type: 'object',
      required: ['voice'],
      properties: {
        voice: {
          description: 'The voice to use for the generated speech.',
          discriminator: { propertyName: 'type' },
          oneOf: [
            {
              type: 'object',
              required: ['type', 'presetId'],
              properties: {
                type: { type: 'string', const: 'runway-preset' },
                presetId: { type: 'string', enum: ['Maya', 'Clint', 'Arjun'] },
              },
            },
          ],
        },
      },
    };
    const stsFlags = buildFlagsFromFields(introspectSchema(stsSchema));
    const stsHelp = formatModelHelp({
      endpointPath: '/v1/speech_to_speech',
      modelName: 'eleven_multilingual_sts_v2',
      entry: {
        path: '/v1/speech_to_speech',
        requestName: 'eleven_multilingual_sts_v2',
        state: 'available',
      },
      flags: stsFlags,
    });
    expect(stsHelp).toContain('--voice <value|json>');
    expect(stsHelp).toContain('Examples: --voice Maya');
    expect(stsHelp).toContain('--voice.preset-id Maya');
    expect(stsHelp).toContain('--voice.preset-id <choice>');

    // UUID format hints on custom voice ID and standalone draftTaskId
    const uuidSchema: JsonSchema = {
      type: 'object',
      properties: {
        draftTaskId: {
          type: 'string',
          format: 'uuid',
          pattern:
            '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$',
        },
        voice: {
          discriminator: { propertyName: 'type' },
          oneOf: [
            {
              type: 'object',
              required: ['type', 'presetId'],
              properties: {
                type: { type: 'string', const: 'runway-preset' },
                presetId: { type: 'string', enum: ['Maya', 'Clint'] },
              },
            },
            {
              type: 'object',
              required: ['type', 'id'],
              properties: {
                type: { type: 'string', const: 'custom' },
                id: {
                  type: 'string',
                  format: 'uuid',
                  pattern:
                    '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$',
                },
              },
            },
          ],
        },
      },
    };
    const uuidHelp = formatModelHelp({
      endpointPath: '/v1/text_to_speech',
      modelName: 'eleven_multilingual_v2',
      entry: {
        path: '/v1/text_to_speech',
        requestName: 'eleven_multilingual_v2',
        state: 'available',
      },
      flags: buildFlagsFromFields(introspectSchema(uuidSchema)),
    });
    expect(uuidHelp).toContain('--draft-task-id <uuid>');
    expect(uuidHelp).toContain('--voice.id <uuid>');
    expect(uuidHelp).toContain('--voice custom=<uuid>');
    expect(uuidHelp).toContain('{"type":"custom","id":<uuid>}');
  });
});
