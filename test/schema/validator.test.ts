import { describe, expect, it } from 'vitest';
import type { JsonSchema } from '../../src/catalog/types.js';
import {
  collectLocalMediaLocations,
  substituteMediaPlaceholders,
} from '../../src/schema/bodyBuilder.js';
import { formatValidationErrors, validateRequestBody } from '../../src/schema/validator.js';
import { realSchemas } from '../helpers.js';

describe('schema/validator', () => {
  it('validates valid payloads across multiple real draft-2020-12 schemas', () => {
    const t2i = validateRequestBody(
      {
        model: 'gen4_image',
        promptText: 'a serene mountain lake at dawn',
        ratio: '1024:1024',
        referenceImages: [{ uri: 'https://example.com/ref.png', tag: 'lake' }],
        contentModeration: { publicFigureThreshold: 'auto' },
      },
      realSchemas['text_to_image::gen4_image']!
    );
    expect(t2i.valid).toBe(true);

    const seedanceAuto = validateRequestBody(
      {
        model: 'seedance2_5',
        promptImage: 'runway://abc123456789',
        duration: 'auto',
        audio: false,
      },
      realSchemas['image_to_video::seedance2_5']!
    );
    expect(seedanceAuto.valid).toBe(true);

    const seedanceInt = validateRequestBody(
      {
        model: 'seedance2_5',
        promptImage: [
          { uri: 'https://example.com/first.png', position: 'first' },
          { uri: 'https://example.com/last.png', position: 'last' },
        ],
        duration: 8,
        referenceAudio: [{ type: 'audio', uri: 'https://example.com/a.mp3' }],
      },
      realSchemas['image_to_video::seedance2_5']!
    );
    expect(seedanceInt.valid).toBe(true);
  });

  it('validates payloads with local media paths when placeholder URIs are substituted', () => {
    const schema = realSchemas['image_to_video::gen4.5']!;
    const body = {
      model: 'gen4.5',
      promptText: 'camera pans slowly',
      promptImage: './local-cat.png',
      ratio: '1280:720',
      duration: 5,
    };
    const locs = collectLocalMediaLocations(body, schema);
    const placeholder = substituteMediaPlaceholders(body, locs);
    const res = validateRequestBody(placeholder, schema);
    expect(res.valid).toBe(true);
  });

  it('formats missing required fields, bad enums, numeric bounds, and union failures cleanly', () => {
    const schema = realSchemas['image_to_video::seedance2_5']!;
    const res = validateRequestBody(
      {
        model: 'seedance2_5',
        duration: 'forever',
        ratio: '9999:9999',
        extraBadField: 123,
      },
      schema
    );

    expect(res.valid).toBe(false);
    const formatted = formatValidationErrors(res.issues, 'seedance2_5');
    expect(formatted).toContain('Missing required option --prompt-image');
    expect(formatted).toContain('--duration must be an integer (4..30) or one of: "auto"');
    expect(formatted).toContain('Invalid value for --ratio');
    expect(formatted).toContain('Unknown parameter --extra-bad-field');
  });

  it('collapses noisy media URI anyOf sub-errors into a single readable error', () => {
    const schema = realSchemas['image_to_video::gen4.5']!;
    const res = validateRequestBody(
      {
        model: 'gen4.5',
        promptText: 'zoom in',
        promptImage: 'not-a-valid-uri',
        ratio: '1280:720',
        duration: 5,
      },
      schema
    );

    expect(res.valid).toBe(false);
    const promptImgIssues = res.issues.filter(i => i.field === 'promptImage');
    expect(promptImgIssues).toHaveLength(1);
    expect(promptImgIssues[0]?.message).toContain(
      '--prompt-image must be a valid image HTTPS URL, runway:// URI, data URI, or local file path'
    );
  });

  it('omits the string URL anyOf error when an array value fails an item-level constraint', () => {
    const schema = realSchemas['image_to_video::gen4.5']!;
    const res = validateRequestBody(
      {
        model: 'gen4.5',
        promptText: 'zoom in',
        promptImage: [{ uri: 'https://example.com/a.png' }],
        ratio: '1280:720',
        duration: 5,
      },
      schema
    );

    expect(res.valid).toBe(false);
    const formatted = formatValidationErrors(res.issues, 'gen4.5');
    expect(formatted).toContain('Missing required property "position" in --prompt-image[0]');
    expect(formatted).not.toContain('must be a valid image HTTPS URL');
  });

  it('preserves maxLength/minLength errors for media URIs that match an allowed scheme', () => {
    const schema = realSchemas['image_to_video::gen4.5']!;
    const overlongUrl = `https://example.com/${'a'.repeat(2030)}`;
    expect(overlongUrl.length).toBeGreaterThan(2048);

    const res = validateRequestBody(
      {
        model: 'gen4.5',
        promptText: 'zoom in',
        promptImage: overlongUrl,
        ratio: '1280:720',
        duration: 5,
      },
      schema
    );

    expect(res.valid).toBe(false);
    const promptImgIssues = res.issues.filter(i => i.field === 'promptImage');
    expect(promptImgIssues).toHaveLength(1);
    expect(promptImgIssues[0]?.message).toBe('--prompt-image must be at most 2048 characters');

    // Too-short https:// URL also reports minLength instead of generic scheme error
    const shortRes = validateRequestBody(
      {
        model: 'gen4.5',
        promptText: 'zoom in',
        promptImage: 'https://a',
        ratio: '1280:720',
        duration: 5,
      },
      schema
    );
    expect(shortRes.valid).toBe(false);
    const shortIssues = shortRes.issues.filter(i => i.field === 'promptImage');
    expect(shortIssues).toHaveLength(1);
    expect(shortIssues[0]?.message).toContain('--prompt-image must be at least');
  });

  it('distinguishes missing properties inside non-flattened objects from flattened CLI options', () => {
    // Act-Two character is a media-object (not flattened into --character.uri)
    const actTwoSchema = realSchemas['character_performance::act_two']!;
    const actRes = validateRequestBody(
      {
        model: 'act_two',
        character: { type: 'image' },
        reference: { type: 'video', uri: 'https://example.com/ref.mp4' },
        ratio: '1280:720',
      },
      actTwoSchema
    );
    expect(actRes.valid).toBe(false);
    expect(actRes.issues).toEqual([
      {
        field: 'character.uri',
        flag: '--character',
        message: 'Missing required property "uri" in --character',
      },
    ]);

    // Flattened plain objects still report Missing required option --parent.child
    const flatRes = validateRequestBody(
      { settings: {} },
      {
        type: 'object',
        properties: {
          settings: {
            type: 'object',
            required: ['mode'],
            properties: {
              mode: { type: 'string' },
            },
          },
        },
      }
    );
    expect(flatRes.valid).toBe(false);
    expect(flatRes.issues).toEqual([
      {
        field: 'settings.mode',
        flag: '--settings.mode',
        message: 'Missing required option --settings.mode',
      },
    ]);
  });

  it('rejects async JSON Schemas ($async: true) instead of treating a Promise as valid', () => {
    const asyncSchema = {
      $async: true,
      type: 'object',
      required: ['promptText'],
      properties: {
        promptText: { type: 'string' },
      },
    };
    expect(() => validateRequestBody({}, asyncSchema)).toThrow(/Async JSON Schemas/);
  });

  it('filters non-selected Act-Two character union branches and unescapes RFC 6901 JSON Pointer field names', () => {
    const actTwoSchema = realSchemas['character_performance::act_two']!;
    const actRes = validateRequestBody(
      {
        model: 'act_two',
        character: { type: 'image', uri: 'http://insecure.example.com/actor.png' },
        reference: { type: 'video', uri: 'https://example.com/ref.mp4' },
        ratio: '1280:720',
      },
      actTwoSchema
    );
    expect(actRes.valid).toBe(false);
    const formattedAct = formatValidationErrors(actRes.issues, 'act_two');
    expect(formattedAct).toContain('property "uri" in --character');
    expect(formattedAct).not.toContain('--character.uri');
    expect(formattedAct).toContain('image HTTPS URL');
    expect(formattedAct).not.toContain('must equal "video"');

    const pointerRes = validateRequestBody(
      { 'image/name': 123, 'tilde~key': 456 },
      {
        type: 'object',
        properties: {
          'image/name': { type: 'string' },
          'tilde~key': { type: 'string' },
        },
      }
    );
    expect(pointerRes.valid).toBe(false);
    expect(pointerRes.issues.map(i => i.field)).toContain('image/name');
    expect(pointerRes.issues.map(i => i.field)).toContain('tilde~key');
    expect(pointerRes.issues.every(i => !i.field.includes('~1') && !i.field.includes('~0'))).toBe(
      true
    );

    // Discriminated union array items keep their own selected-branch URI errors
    const arrayUnionRes = validateRequestBody(
      {
        media: [
          { type: 'image', uri: 'http://bad-image.example.com/a.png' },
          { type: 'video', uri: 'http://bad-video.example.com/b.mp4' },
        ],
      },
      {
        type: 'object',
        properties: {
          media: {
            type: 'array',
            items: {
              anyOf: [
                {
                  type: 'object',
                  required: ['type', 'uri'],
                  properties: {
                    type: { const: 'image' },
                    uri: { type: 'string', pattern: '^https://' },
                  },
                },
                {
                  type: 'object',
                  required: ['type', 'uri'],
                  properties: {
                    type: { const: 'video' },
                    uri: { type: 'string', pattern: '^https://' },
                  },
                },
              ],
            },
          },
        },
      }
    );
    expect(arrayUnionRes.valid).toBe(false);
    expect(arrayUnionRes.issues.map(i => i.field)).toContain('media.0.uri');
    expect(arrayUnionRes.issues.map(i => i.field)).toContain('media.1.uri');

    // Standalone media pattern without anyOf/oneOf still reports an issue
    const standaloneMediaRes = validateRequestBody(
      { image: 'https://example.com/not-data-uri.png' },
      {
        type: 'object',
        properties: {
          image: { type: 'string', pattern: '^data:image/' },
        },
      }
    );
    expect(standaloneMediaRes.valid).toBe(false);
    expect(standaloneMediaRes.issues.length).toBe(1);
    expect(standaloneMediaRes.issues[0]!.field).toBe('image');
  });

  it('lists every allowed enum value up to 20, and points to the full list when a longer one is shortened', () => {
    const schemaWithChoices = (count: number) =>
      ({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          ratio: { type: 'string', enum: Array.from({ length: count }, (_, i) => `${i + 1}:1`) },
        },
        required: ['ratio'],
        additionalProperties: false,
      }) as unknown as Parameters<typeof validateRequestBody>[1];

    const sixteen = validateRequestBody({ ratio: 'bad' }, schemaWithChoices(16));
    const sixteenText = formatValidationErrors(sixteen.issues, 'some_model');
    expect(sixteenText).toContain('Invalid value for --ratio');
    expect(sixteenText).toContain('"16:1"');
    expect(sixteenText).not.toContain('models describe');

    const twentyFive = validateRequestBody({ ratio: 'bad' }, schemaWithChoices(25));
    const twentyFiveText = formatValidationErrors(twentyFive.issues, 'some_model');
    expect(twentyFiveText).toContain('(25 allowed)');
    expect(twentyFiveText).not.toContain('"25:1"');
    expect(twentyFiveText).toContain('runway models describe some_model --json');
  });

  it('renders identifier/tag pattern errors in plain English naming the invalid value (DEV-509)', () => {
    const schema = {
      type: 'object',
      properties: {
        referenceImages: {
          type: 'array',
          items: {
            type: 'object',
            required: ['uri'],
            properties: {
              uri: { type: 'string' },
              tag: { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9_]+$' },
            },
          },
        },
        shortTag: { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9_]*$' },
      },
    };
    const res = validateRequestBody(
      {
        referenceImages: [{ uri: 'https://example.com/a.png', tag: '1hut' }],
        shortTag: '9bad',
      },
      schema
    );
    expect(res.valid).toBe(false);
    const formatted = formatValidationErrors(res.issues, 'gen4_image');
    expect(formatted).toContain('"1hut"');
    expect(formatted).toContain('must start with a letter');
    expect(formatted).toContain('at least 2 characters');
    expect(formatted).toContain('"9bad"');
    expect(formatted).not.toContain('^[a-zA-Z]');

    // Oversized invalid tag values are truncated before quoting into stderr diagnostics
    const hugeTag = `1${'a'.repeat(500)}`;
    const hugeRes = validateRequestBody({ shortTag: hugeTag }, schema);
    expect(hugeRes.valid).toBe(false);
    const hugeMsg = hugeRes.issues[0]!.message;
    expect(hugeMsg).toContain(`"${hugeTag.slice(0, 64)}..."`);
    expect(hugeMsg.length).toBeLessThan(250);
  });

  it('only suggests --parent.child when that nested CLI flag is actually registered (DEV-506)', () => {
    // 1. Discriminated union DOES register --voice.preset-id, so enum & required errors suggest it
    const ttsSchema: JsonSchema = {
      type: 'object',
      required: ['voice'],
      properties: {
        voice: {
          oneOf: [
            {
              type: 'object',
              required: ['type', 'presetId'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', const: 'runway-preset' },
                presetId: { type: 'string', enum: ['Maya', 'Arjun', 'Serene'] },
              },
            },
            {
              type: 'object',
              required: ['type', 'id'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', const: 'custom' },
                id: { type: 'string' },
              },
            },
          ],
        },
      },
    };
    const badPreset = validateRequestBody(
      { voice: { type: 'runway-preset', presetId: 'Rumbleton' } },
      ttsSchema
    );
    expect(badPreset.valid).toBe(false);
    const badPresetText = formatValidationErrors(badPreset.issues, 'eleven_multilingual_v2');
    expect(badPresetText).toContain('Invalid value for --voice.preset-id');

    const missingPreset = validateRequestBody({ voice: { type: 'runway-preset' } }, ttsSchema);
    expect(missingPreset.valid).toBe(false);
    expect(formatValidationErrors(missingPreset.issues, 'eleven_multilingual_v2')).toContain(
      'Missing required option --voice.preset-id'
    );

    // 2. Non-discriminated anyOf object does NOT register --payload.mode, so validator never suggests it
    const unflattenedSchema = {
      type: 'object',
      properties: {
        payload: {
          anyOf: [
            {
              type: 'object',
              required: ['mode'],
              properties: {
                mode: { type: 'string', enum: ['fast', 'accurate'] },
              },
            },
            { type: 'string' },
          ],
        },
      },
    };
    const badUnflattened = validateRequestBody({ payload: { mode: 'turbo' } }, unflattenedSchema);
    expect(badUnflattened.valid).toBe(false);
    const unflattenedText = formatValidationErrors(badUnflattened.issues, 'custom_model');
    expect(unflattenedText).toContain('property "mode" in --payload');
    expect(unflattenedText).not.toContain('--payload.mode');
  });

  it('suppresses duplicate wrapper oneOf error on single-branch STS voice (DEV-513)', () => {
    const stsSchema: JsonSchema = {
      type: 'object',
      required: ['voice'],
      properties: {
        voice: {
          discriminator: { propertyName: 'type' },
          oneOf: [
            {
              type: 'object',
              required: ['type', 'presetId'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', const: 'runway-preset' },
                presetId: { type: 'string', enum: ['Maya', 'Clint', 'Arjun'] },
              },
            },
          ],
        },
      },
    };
    const badPreset = validateRequestBody(
      { voice: { type: 'runway-preset', presetId: 'Rumbleton' } },
      stsSchema
    );
    expect(badPreset.valid).toBe(false);
    expect(badPreset.issues).toHaveLength(1);
    expect(badPreset.issues[0]!.message).toContain('Invalid value for --voice.preset-id');
  });

  it('uses schema minLength/maxLength for tag errors and emits one line for 1-char tags (DEV-514)', () => {
    const gen4Schema: JsonSchema = {
      type: 'object',
      properties: {
        referenceImages: {
          type: 'array',
          items: {
            type: 'object',
            required: ['uri'],
            properties: {
              uri: { type: 'string' },
              tag: {
                type: 'string',
                minLength: 3,
                maxLength: 16,
                pattern: '^[a-zA-Z][a-zA-Z0-9_]+$',
              },
            },
          },
        },
        boundedTag: {
          type: 'string',
          pattern: '^[a-zA-Z][a-zA-Z0-9_]{2,15}$',
        },
      },
    };

    // 1-letter tag fails both minLength and pattern, but reports one consistent 3..16 message
    const oneChar = validateRequestBody(
      { referenceImages: [{ uri: 'https://example.com/a.png', tag: 's' }] },
      gen4Schema
    );
    expect(oneChar.valid).toBe(false);
    expect(oneChar.issues).toHaveLength(1);
    expect(oneChar.issues[0]!.message).toContain('3 to 16 characters');
    expect(oneChar.issues[0]!.message).not.toContain('at least 2 characters');

    // Invalid start digit reports 3 to 16 characters (not "at least 2")
    const digitStart = validateRequestBody(
      { referenceImages: [{ uri: 'https://example.com/a.png', tag: '1sign' }] },
      gen4Schema
    );
    expect(digitStart.valid).toBe(false);
    expect(digitStart.issues).toHaveLength(1);
    expect(digitStart.issues[0]!.message).toContain('3 to 16 characters');
    expect(digitStart.issues[0]!.message).not.toContain('at least 2 characters');

    // 2-letter tag passes pattern and reports minLength cleanly
    const twoChar = validateRequestBody(
      { referenceImages: [{ uri: 'https://example.com/a.png', tag: 'si' }] },
      gen4Schema
    );
    expect(twoChar.valid).toBe(false);
    expect(twoChar.issues).toHaveLength(1);
    expect(twoChar.issues[0]!.message).toContain('must be at least 3 characters');

    // 17-letter tag passes pattern and reports maxLength cleanly
    const tooLong = validateRequestBody(
      { referenceImages: [{ uri: 'https://example.com/a.png', tag: 'a'.repeat(17) }] },
      gen4Schema
    );
    expect(tooLong.valid).toBe(false);
    expect(tooLong.issues).toHaveLength(1);
    expect(tooLong.issues[0]!.message).toContain('must be at most 16 characters');

    // Explicit {2,15} regex quantifier reports 3 to 16 characters even without minLength/maxLength
    const bounded = validateRequestBody({ boundedTag: '1bad' }, gen4Schema);
    expect(bounded.valid).toBe(false);
    expect(bounded.issues).toHaveLength(1);
    expect(bounded.issues[0]!.message).toContain('3 to 16 characters');
  });

  it('formats UUID pattern and format failures into one plain-English line with example UUID (DEV-515)', () => {
    const uuidPattern =
      '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$';
    const schema: JsonSchema = {
      type: 'object',
      properties: {
        draftTaskId: {
          type: 'string',
          format: 'uuid',
          pattern: uuidPattern,
        },
        voice: {
          discriminator: { propertyName: 'type' },
          oneOf: [
            {
              type: 'object',
              required: ['type', 'presetId'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', const: 'runway-preset' },
                presetId: { type: 'string', enum: ['Maya', 'Arjun'] },
              },
            },
            {
              type: 'object',
              required: ['type', 'id'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', const: 'custom' },
                id: {
                  type: 'string',
                  format: 'uuid',
                  pattern: uuidPattern,
                },
              },
            },
          ],
        },
      },
    };

    // Custom voice ID failure collapses pattern + format into one clean UUID message
    const badVoice = validateRequestBody({ voice: { type: 'custom', id: 'abc123' } }, schema);
    expect(badVoice.valid).toBe(false);
    expect(badVoice.issues).toHaveLength(1);
    const voiceMsg = badVoice.issues[0]!.message;
    expect(voiceMsg).toContain('--voice.id');
    expect(voiceMsg).toContain('"abc123"');
    expect(voiceMsg).toContain('valid UUID');
    expect(voiceMsg).toContain('3f6c1e2a-9b4d-4c8e-a1f2-5d6e7f8a9b0c');
    expect(voiceMsg).not.toContain('[0-9a-fA-F]');
    expect(voiceMsg).not.toContain('must match format');

    // Non-v4 UUID passes ajv format:"uuid" but fails v4 pattern — still produces clean UUID message
    const nonV4 = validateRequestBody(
      { voice: { type: 'custom', id: '11111111-1111-1111-1111-111111111111' } },
      schema
    );
    expect(nonV4.valid).toBe(false);
    expect(nonV4.issues).toHaveLength(1);
    expect(nonV4.issues[0]!.message).toContain('valid UUID');
    expect(nonV4.issues[0]!.message).not.toContain('[0-9a-fA-F]');

    // Standalone UUID field (seedance2_5.draftTaskId) gets the same single clean message
    const badDraft = validateRequestBody({ draftTaskId: 'not-a-uuid' }, schema);
    expect(badDraft.valid).toBe(false);
    expect(badDraft.issues).toHaveLength(1);
    expect(badDraft.issues[0]!.message).toContain('--draft-task-id');
    expect(badDraft.issues[0]!.message).toContain('valid UUID');
    expect(badDraft.issues[0]!.message).not.toContain('[0-9a-fA-F]');
  });
});
