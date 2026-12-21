import { describe, expect, it } from 'vitest';
import type { JsonSchema } from '../../src/catalog/types.js';
import {
  detectMediaType,
  introspectSchema,
  stripSentinelBound,
} from '../../src/schema/introspect.js';
import { realSchemas } from '../helpers.js';

describe('schema/introspect', () => {
  it('introspects gen4_image text_to_image schema including referenceImages and contentModeration', () => {
    const fields = introspectSchema(realSchemas['text_to_image::gen4_image']!);
    const byName = new Map(fields.map(f => [f.name, f]));

    // `model` is excluded from user-settable fields
    expect(byName.has('model')).toBe(false);

    const promptText = byName.get('promptText')!;
    expect(promptText.kind).toBe('string');
    expect(promptText.required).toBe(true);
    expect(promptText.minLength).toBe(1);
    expect(promptText.maxLength).toBe(1000);

    const ratio = byName.get('ratio')!;
    expect(ratio.kind).toBe('string');
    expect(ratio.required).toBe(true);
    expect(ratio.enumValues).toContain('1024:1024');

    const refImages = byName.get('referenceImages')!;
    expect(refImages.kind).toBe('media-array');
    expect(refImages.mediaType).toBe('image');
    expect(refImages.maxItems).toBe(3);
    expect(refImages.extraStringFields).toContain('tag');

    const contentMod = byName.get('contentModeration')!;
    expect(contentMod.kind).toBe('object');
    expect(contentMod.children?.map(c => c.name)).toEqual(['publicFigureThreshold']);
    expect(contentMod.children?.[0]?.enumValues).toEqual(['auto', 'low']);
  });

  it('introspects seedance2_5 scalar-union duration, promptImage single-or-array, and referenceAudio', () => {
    const fields = introspectSchema(realSchemas['image_to_video::seedance2_5']!);
    const byName = new Map(fields.map(f => [f.name, f]));

    const duration = byName.get('duration')!;
    expect(duration.kind).toBe('scalar-union');
    expect(duration.numericType).toBe('integer');
    expect(duration.minimum).toBe(4);
    expect(duration.maximum).toBe(30);
    expect(duration.literals).toEqual(['auto']);

    const promptImage = byName.get('promptImage')!;
    expect(promptImage.kind).toBe('media-or-array');
    expect(promptImage.mediaType).toBe('image');
    expect(promptImage.positions).toEqual(['first', 'last']);
    expect(promptImage.positionRequired).toBe(false);

    const refAudio = byName.get('referenceAudio')!;
    expect(refAudio.kind).toBe('media-array');
    expect(refAudio.mediaType).toBe('audio');
    expect(refAudio.constFields).toEqual({ type: 'audio' });
    expect(refAudio.maxItems).toBe(10);

    const audio = byName.get('audio')!;
    expect(audio.kind).toBe('boolean');
    expect(audio.defaultValue).toBe(true);
  });

  it('introspects wan3 untyped promptImage array and referenceVideos/referenceAudio', () => {
    const fields = introspectSchema(realSchemas['image_to_video::wan3']!);
    const byName = new Map(fields.map(f => [f.name, f]));

    const promptImage = byName.get('promptImage')!;
    expect(promptImage.kind).toBe('media-or-array');
    expect(promptImage.mediaType).toBe('image');
    expect(promptImage.maxItems).toBe(10);

    const refVideos = byName.get('referenceVideos')!;
    expect(refVideos.kind).toBe('media-array');
    expect(refVideos.mediaType).toBe('video');
    expect(refVideos.constFields).toEqual({ type: 'video' });
  });

  it('introspects klingO3_4k nested providerSettings and references', () => {
    const fields = introspectSchema(realSchemas['image_to_video::klingO3_4k']!);
    const byName = new Map(fields.map(f => [f.name, f]));

    const providerSettings = byName.get('providerSettings')!;
    expect(providerSettings.kind).toBe('object');
    expect(providerSettings.children?.map(c => c.name)).toEqual(['multiPrompt', 'shotType']);

    const references = byName.get('references')!;
    expect(references.kind).toBe('media-or-array');
    expect(references.mediaType).toBe('image');
  });

  it('introspects act_two discriminated oneOf media objects (character & reference)', () => {
    const fields = introspectSchema(realSchemas['character_performance::act_two']!);
    const byName = new Map(fields.map(f => [f.name, f]));

    const character = byName.get('character')!;
    expect(character.kind).toBe('media-object');
    expect(character.mediaTypes).toEqual(['image', 'video']);
    expect(character.mediaVariants).toHaveLength(2);

    const reference = byName.get('reference')!;
    expect(reference.kind).toBe('media-object');
    expect(reference.mediaTypes).toEqual(['video']);
  });

  it('strips ±Number.MAX_SAFE_INTEGER sentinel bounds (e.g. eleven_voice_dubbing.numSpeakers)', () => {
    expect(stripSentinelBound(Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(stripSentinelBound(-Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(stripSentinelBound(10)).toBe(10);

    const fields = introspectSchema(realSchemas['voice_dubbing::eleven_voice_dubbing']!);
    const numSpeakers = fields.find(f => f.name === 'numSpeakers')!;
    expect(numSpeakers).toBeDefined();
    expect(numSpeakers.maximum).toBeUndefined();
    expect(numSpeakers.exclusiveMinimum).toBe(0);
  });

  it('detects media types strictly from ^data:(image|video|audio)/ pattern', () => {
    expect(
      detectMediaType({
        anyOf: [
          { type: 'string', pattern: '^https:\\/\\/.*' },
          { type: 'string', pattern: '^data:video\\/.*' },
        ],
      })
    ).toBe('video');

    expect(
      detectMediaType({
        type: 'string',
        pattern: '^[a-z]+$',
      })
    ).toBeUndefined();
  });

  it('handles union-item media arrays (gen4_aleph references), numeric const unions (5 | 10), and enum | custom string unions', () => {
    const fields = introspectSchema({
      type: 'object',
      properties: {
        references: {
          type: 'array',
          maxItems: 4,
          items: {
            oneOf: [
              {
                type: 'object',
                properties: {
                  type: { type: 'string', const: 'image' },
                  uri: { type: 'string', pattern: '^data:image\\/.*' },
                },
                required: ['type', 'uri'],
              },
            ],
          },
        },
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
    });

    const byName = new Map(fields.map(f => [f.name, f]));

    const refs = byName.get('references')!;
    expect(refs.kind).toBe('media-array');
    expect(refs.mediaType).toBe('image');
    expect(refs.constFields).toEqual({ type: 'image' });
    expect(refs.mediaVariants).toHaveLength(1);

    const duration = byName.get('duration')!;
    expect(duration.kind).toBe('number');
    expect(duration.enumValues).toEqual([5, 10]);

    const ratio = byName.get('ratio')!;
    expect(ratio.kind).toBe('string');
    expect(ratio.enumValues).toEqual(['1280:720', '720:1280']);
    expect(ratio.allowCustomString).toBe(true);
  });

  it('introspects generic discriminated object unions (TTS voice and non-voice schemas) (DEV-506)', () => {
    const schema: JsonSchema = {
      type: 'object',
      required: ['voice'],
      properties: {
        voice: {
          oneOf: [
            {
              type: 'object',
              required: ['type', 'presetId'],
              properties: {
                type: { type: 'string', const: 'runway-preset' },
                presetId: { type: 'string', enum: ['Maya', 'Arjun', 'Serene'] },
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
        exportTarget: {
          anyOf: [
            {
              type: 'object',
              required: ['kind', 'codec'],
              properties: {
                kind: { type: 'string', const: 'mp4' },
                codec: { type: 'string', enum: ['h264', 'h265'] },
                label: { type: 'string' },
              },
            },
            {
              type: 'object',
              required: ['kind', 'fps'],
              properties: {
                kind: { type: 'string', const: 'gif' },
                fps: { type: 'integer', minimum: 1, maximum: 60 },
                label: { type: 'string' },
              },
            },
          ],
        },
      },
    };

    const fields = introspectSchema(schema);
    const byName = new Map(fields.map(f => [f.name, f]));

    const voice = byName.get('voice')!;
    expect(voice.kind).toBe('discriminated-object');
    expect(voice.discriminatorKey).toBe('type');
    expect(voice.objectVariants?.map(v => v.discriminatorValue)).toEqual([
      'runway-preset',
      'custom',
    ]);
    expect(voice.children?.map(c => c.name)).toEqual(['type', 'presetId', 'id']);

    const exportTarget = byName.get('exportTarget')!;
    expect(exportTarget.kind).toBe('discriminated-object');
    expect(exportTarget.discriminatorKey).toBe('kind');
    expect(exportTarget.objectVariants?.map(v => v.discriminatorValue)).toEqual(['mp4', 'gif']);
    expect(exportTarget.children?.map(c => c.name)).toEqual(['kind', 'codec', 'label', 'fps']);
  });

  it('classifies single-branch discriminated unions (STS voice) without misclassifying media or plain objects (DEV-513)', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: {
        voice: {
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
        reference: {
          discriminator: { propertyName: 'type' },
          oneOf: [
            {
              type: 'object',
              required: ['type', 'uri'],
              properties: {
                type: { type: 'string', const: 'video' },
                uri: {
                  anyOf: [
                    { type: 'string', pattern: '^https://.*' },
                    { type: 'string', pattern: '^data:video/.*' },
                  ],
                },
              },
            },
          ],
        },
        seedVoice: {
          type: 'object',
          required: ['type', 'audioUri'],
          properties: {
            type: { type: 'string', const: 'reference-audio' },
            audioUri: { type: 'string', pattern: '^https://.*' },
          },
        },
        nullablePlain: {
          anyOf: [
            {
              type: 'object',
              properties: {
                prompt: { type: 'string' },
                style: { type: 'string' },
              },
            },
            { type: 'null' },
          ],
        },
      },
    };

    const byName = new Map(introspectSchema(schema).map(f => [f.name, f]));

    const voice = byName.get('voice')!;
    expect(voice.kind).toBe('discriminated-object');
    expect(voice.discriminatorKey).toBe('type');
    expect(voice.objectVariants?.map(v => v.discriminatorValue)).toEqual(['runway-preset']);
    expect(voice.children?.map(c => c.name)).toEqual(['type', 'presetId']);

    // Single-branch media object stays media-object (act_two.reference)
    expect(byName.get('reference')!.kind).toBe('media-object');
    // Plain object without oneOf/anyOf stays object (seed_audio.voice)
    expect(byName.get('seedVoice')!.kind).toBe('object');
    // Nullable plain object without discriminator/const is not misclassified
    expect(byName.get('nullablePlain')!.kind).not.toBe('discriminated-object');
  });
});
