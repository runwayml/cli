import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { JsonSchema } from '../../src/catalog/types.js';
import {
  applyUploadedMediaUris,
  buildRequestBody,
  collectLocalMediaLocations,
  FlagParseError,
  loadInputJson,
  substituteMediaPlaceholders,
  UnknownFlagError,
} from '../../src/schema/bodyBuilder.js';
import { buildFlagsFromFields } from '../../src/schema/flagBuilder.js';
import { introspectSchema } from '../../src/schema/introspect.js';
import { createTempDir, realSchemas } from '../helpers.js';

describe('schema/bodyBuilder', () => {
  it('builds seedance2_5 body with scalar-union duration, booleans, repeatable promptImage positions, and referenceAudio', () => {
    const schema = realSchemas['image_to_video::seedance2_5']!;
    const flags = buildFlagsFromFields(introspectSchema(schema));

    const bodyAuto = buildRequestBody({
      modelName: 'seedance2_5',
      flags,
      dynamicArgs: [
        '--prompt-image',
        'first=./start.png',
        '--prompt-image',
        'last=./end.png',
        '--prompt-text',
        'smooth morph',
        '--duration',
        'auto',
        '--no-audio',
        '--reference-audio',
        './voice.mp3',
        '--seed',
        '42',
      ],
    });

    expect(bodyAuto).toEqual({
      model: 'seedance2_5',
      promptImage: [
        { uri: './start.png', position: 'first' },
        { uri: './end.png', position: 'last' },
      ],
      promptText: 'smooth morph',
      duration: 'auto',
      audio: false,
      referenceAudio: [{ type: 'audio', uri: './voice.mp3' }],
      seed: 42,
    });

    const bodyNum = buildRequestBody({
      modelName: 'seedance2_5',
      flags,
      dynamicArgs: [
        '--promptImage',
        'https://example.com/img.png',
        '--duration',
        '10',
        '--audio',
        'true',
      ],
    });

    expect(bodyNum).toEqual({
      model: 'seedance2_5',
      promptImage: 'https://example.com/img.png',
      duration: 10,
      audio: true,
    });
  });

  it('builds media reference arrays with singular aliases and optional tags (gen4_image & wan3)', () => {
    const imgSchema = realSchemas['text_to_image::gen4_image']!;
    const imgFlags = buildFlagsFromFields(introspectSchema(imgSchema));

    const imgBody = buildRequestBody({
      modelName: 'gen4_image',
      flags: imgFlags,
      dynamicArgs: [
        '--prompt-text',
        'a portrait of @hero',
        '--ratio',
        '1024:1024',
        '--reference-image',
        'hero=./hero.png',
        '--reference-image',
        './style.jpg',
        '--content-moderation.public-figure-threshold',
        'low',
      ],
    });

    expect(imgBody).toEqual({
      model: 'gen4_image',
      promptText: 'a portrait of @hero',
      ratio: '1024:1024',
      referenceImages: [{ uri: './hero.png', tag: 'hero' }, { uri: './style.jpg' }],
      contentModeration: {
        publicFigureThreshold: 'low',
      },
    });

    const wanSchema = realSchemas['image_to_video::wan3']!;
    const wanFlags = buildFlagsFromFields(introspectSchema(wanSchema));
    const wanBody = buildRequestBody({
      modelName: 'wan3',
      flags: wanFlags,
      dynamicArgs: [
        '--prompt-text',
        'cinematic scene',
        '--prompt-image',
        './frame.png',
        '--reference-video',
        './ref1.mp4',
        '--reference-video',
        './ref2.mp4',
      ],
    });

    expect(wanBody.referenceVideos).toEqual([
      { type: 'video', uri: './ref1.mp4' },
      { type: 'video', uri: './ref2.mp4' },
    ]);
  });

  it('supports nested JSON flags, dot-path overrides, --input file, and --param escape hatch', () => {
    const tmp = createTempDir();
    const inputPath = path.join(tmp, 'req.json');
    fs.writeFileSync(
      inputPath,
      JSON.stringify({
        promptText: 'from input file',
        promptImage: 'https://example.com/a.png',
        duration: 5,
      })
    );

    const schema = realSchemas['image_to_video::klingO3_4k']!;
    const flags = buildFlagsFromFields(introspectSchema(schema));

    const body = buildRequestBody({
      modelName: 'klingO3_4k',
      flags,
      inputFile: inputPath,
      dynamicArgs: [
        '--prompt-text',
        'overridden by flag',
        '--provider-settings',
        '{"shotType":"customize"}',
        '--reference',
        './ref1.png',
        '--reference',
        './ref2.png',
      ],
      params: [
        'providerSettings.multiPrompt=[{"prompt":"shot one","duration":3},{"prompt":"shot two","duration":4}]',
      ],
    });

    expect(body).toEqual({
      model: 'klingO3_4k',
      promptText: 'overridden by flag',
      promptImage: 'https://example.com/a.png',
      duration: 5,
      providerSettings: {
        shotType: 'customize',
        multiPrompt: [
          { prompt: 'shot one', duration: 3 },
          { prompt: 'shot two', duration: 4 },
        ],
      },
      references: [{ uri: './ref1.png' }, { uri: './ref2.png' }],
    });
  });

  it('handles discriminated media objects on act_two (explicit type or inferred by extension)', () => {
    const schema = realSchemas['character_performance::act_two']!;
    const flags = buildFlagsFromFields(introspectSchema(schema));

    const body = buildRequestBody({
      modelName: 'act_two',
      flags,
      dynamicArgs: [
        '--character',
        './actor.png',
        '--reference',
        './performance.mp4',
        '--body-control',
      ],
    });

    expect(body).toEqual({
      model: 'act_two',
      character: { type: 'image', uri: './actor.png' },
      reference: { type: 'video', uri: './performance.mp4' },
      bodyControl: true,
    });
  });

  it('collects local media paths, substitutes placeholders for validation, and applies uploaded runway:// URIs', () => {
    const schema = realSchemas['image_to_video::seedance2_5']!;
    const body = {
      model: 'seedance2_5',
      promptImage: [
        { uri: './first.png', position: 'first' },
        { uri: 'https://example.com/remote.png', position: 'last' },
      ],
      referenceAudio: [
        { type: 'audio', uri: './clip.mp3' },
        { type: 'audio', uri: 'runway://already-uploaded' },
      ],
    };

    const locs = collectLocalMediaLocations(body, schema);
    expect(locs).toEqual([
      { path: ['promptImage', 0, 'uri'], localPath: './first.png', mediaType: 'image' },
      { path: ['referenceAudio', 0, 'uri'], localPath: './clip.mp3', mediaType: 'audio' },
    ]);

    const placeholder = substituteMediaPlaceholders(body, locs);
    expect((placeholder.promptImage as Array<{ uri: string }>)[0]?.uri).toMatch(
      /^https:\/\/placeholder\.invalid\/upload-0\.png$/
    );
    expect((placeholder.referenceAudio as Array<{ uri: string }>)[0]?.uri).toMatch(
      /^https:\/\/placeholder\.invalid\/upload-1\.mp3$/
    );
    // Original body must not be mutated
    expect((body.promptImage as Array<{ uri: string }>)[0]?.uri).toBe('./first.png');

    const uploadedMap = new Map<string, string>([
      [path.resolve('./first.png'), 'runway://img-token-1'],
      [path.resolve('./clip.mp3'), 'runway://aud-token-2'],
    ]);
    const resolved = applyUploadedMediaUris(body, locs, uploadedMap);
    expect((resolved.promptImage as Array<{ uri: string }>)[0]?.uri).toBe('runway://img-token-1');
    expect((resolved.promptImage as Array<{ uri: string }>)[1]?.uri).toBe(
      'https://example.com/remote.png'
    );
    expect((resolved.referenceAudio as Array<{ uri: string }>)[0]?.uri).toBe(
      'runway://aud-token-2'
    );
  });

  it('throws UnknownFlagError on unrecognized flags', () => {
    const schema = realSchemas['text_to_video::gen4.5']!;
    const flags = buildFlagsFromFields(introspectSchema(schema));

    expect(() =>
      buildRequestBody({
        modelName: 'gen4.5',
        flags,
        dynamicArgs: ['--prompt-text', 'hello', '--nonexistent-flag', '123'],
      })
    ).toThrow(UnknownFlagError);
  });

  it('rejects invalid position prefixes, rejects hex numeric flags, and preserves string types in --param', () => {
    const firstOnlySchema = {
      type: 'object',
      properties: {
        promptText: { type: 'string' },
        seed: { type: 'integer' },
        promptImage: {
          anyOf: [
            { type: 'string', pattern: '^data:image\\/.*' },
            {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  uri: { type: 'string', pattern: '^data:image\\/.*' },
                  position: { type: 'string', enum: ['first'] },
                },
                required: ['uri', 'position'],
              },
            },
          ],
        },
      },
    };
    const flags = buildFlagsFromFields(introspectSchema(firstOnlySchema));

    // Invalid position prefix throws clear FlagParseError instead of falling through as a filename
    expect(() =>
      buildRequestBody({
        modelName: 'first_only',
        flags,
        dynamicArgs: ['--prompt-image', 'last=./a.png'],
      })
    ).toThrow('Invalid position "last" for --prompt-image. Allowed position(s): first.');

    // Hex numeric literal rejected by strict decimal parser
    expect(() =>
      buildRequestBody({
        modelName: 'first_only',
        flags,
        dynamicArgs: ['--seed', '0x10'],
      })
    ).toThrow('Invalid integer value "0x10"');

    // --param preserves string type when schema field is string
    const body = buildRequestBody({
      modelName: 'first_only',
      flags,
      dynamicArgs: [],
      params: ['promptText=123', 'seed=42'],
    });
    expect(body.promptText).toBe('123');
    expect(body.seed).toBe(42);
  });

  it('blocks prototype pollution, preserves array indices in --param, handles URL fragments/existing =-filenames/repeatable arrays/--audio 0/missing values', () => {
    const klingSchema = realSchemas['image_to_video::klingO3_4k']!;
    const klingFlags = buildFlagsFromFields(introspectSchema(klingSchema));

    // 1. Prototype pollution rejected
    expect(() =>
      buildRequestBody({
        modelName: 'klingO3_4k',
        flags: klingFlags,
        dynamicArgs: [],
        params: ['__proto__.polluted=true'],
      })
    ).toThrow('Disallowed property segment "__proto__"');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // 2. Empty dot-only --param key rejected
    expect(() =>
      buildRequestBody({
        modelName: 'klingO3_4k',
        flags: klingFlags,
        dynamicArgs: [],
        params: ['...=123'],
      })
    ).toThrow('Key must contain a property name');

    // 3. Array index override via --param preserves existing array & sibling fields
    const patched = buildRequestBody({
      modelName: 'klingO3_4k',
      flags: klingFlags,
      dynamicArgs: [],
      baseInput: {
        ratio: '3840:2160',
        providerSettings: {
          multiPrompt: [
            { prompt: 'shot 1', duration: 2 },
            { prompt: 'shot 2', duration: 3 },
          ],
        },
      },
      params: ['providerSettings.multiPrompt.0.duration=4'],
    });
    expect(
      (patched.providerSettings as { multiPrompt: Array<{ prompt: string; duration: number }> })
        .multiPrompt
    ).toEqual([
      { prompt: 'shot 1', duration: 4 },
      { prompt: 'shot 2', duration: 3 },
    ]);

    // 4. Repeatable array flag flattens multiple JSON arrays into one array
    const repeated = buildRequestBody({
      modelName: 'klingO3_4k',
      flags: klingFlags,
      dynamicArgs: [
        '--provider-settings.multi-prompt',
        '[{"prompt":"a","duration":2}]',
        '--provider-settings.multi-prompt',
        '[{"prompt":"b","duration":3}]',
      ],
    });
    expect(
      (repeated.providerSettings as { multiPrompt: Array<{ prompt: string; duration: number }> })
        .multiPrompt
    ).toEqual([
      { prompt: 'a', duration: 2 },
      { prompt: 'b', duration: 3 },
    ]);

    // 5. Separated boolean values `--audio 0` and whitespace-padded `--audio ' false '` parse as false
    const audioOff = buildRequestBody({
      modelName: 'klingO3_4k',
      flags: klingFlags,
      dynamicArgs: ['--audio', '0'],
    });
    expect(audioOff.audio).toBe(false);

    const audioPadded = buildRequestBody({
      modelName: 'klingO3_4k',
      flags: klingFlags,
      dynamicArgs: ['--audio', ' false '],
    });
    expect(audioPadded.audio).toBe(false);

    // 5b. Single JSON media object passed to media-or-array flag is wrapped in a one-item array
    const seedanceFlags = buildFlagsFromFields(
      introspectSchema(realSchemas['image_to_video::seedance2_5']!)
    );
    const singleMediaObj = buildRequestBody({
      modelName: 'seedance2_5',
      flags: seedanceFlags,
      dynamicArgs: ['--prompt-image', '{"uri":"https://example.com/a.png","position":"first"}'],
    });
    expect(singleMediaObj.promptImage).toEqual([
      { uri: 'https://example.com/a.png', position: 'first' },
    ]);

    // 6. Flag token immediately following value-taking option is rejected instead of consumed as prompt
    const gen4Flags = buildFlagsFromFields(introspectSchema(realSchemas['text_to_video::gen4.5']!));
    expect(() =>
      buildRequestBody({
        modelName: 'gen4.5',
        flags: gen4Flags,
        dynamicArgs: ['--prompt-text', '--unknown'],
      })
    ).toThrow('Option --prompt-text requires a value');

    // 7. Existing local file with `=` in name is not split as a tag or position shorthand
    const tmpDir = createTempDir();
    const eqFile = path.join(tmpDir, 'frame=cover.png');
    const posFile = path.join(tmpDir, 'first=cover.png');
    fs.writeFileSync(eqFile, 'png');
    fs.writeFileSync(posFile, 'png');
    const imgFlags = buildFlagsFromFields(
      introspectSchema(realSchemas['text_to_image::gen4_image']!)
    );
    const prevCwd = process.cwd();
    try {
      process.chdir(tmpDir);
      const refBody = buildRequestBody({
        modelName: 'gen4_image',
        flags: imgFlags,
        dynamicArgs: ['--reference-images', 'frame=cover.png'],
      });
      expect(refBody.referenceImages).toEqual([{ uri: 'frame=cover.png' }]);

      const posBody = buildRequestBody({
        modelName: 'seedance2_5',
        flags: seedanceFlags,
        dynamicArgs: ['--prompt-image', 'first=cover.png'],
      });
      expect(posBody.promptImage).toBe('first=cover.png');
    } finally {
      process.chdir(prevCwd);
    }

    // 8. Act-Two character URL with `#fragment` infers image type cleanly
    const actTwoFlags = buildFlagsFromFields(
      introspectSchema(realSchemas['character_performance::act_two']!)
    );
    const charBody = buildRequestBody({
      modelName: 'act_two',
      flags: actTwoFlags,
      dynamicArgs: ['--character', 'https://example.com/actor.png#portrait'],
    });
    expect(charBody.character).toEqual({
      type: 'image',
      uri: 'https://example.com/actor.png#portrait',
    });

    // 9. Indexed --param overrides without a base array create an array and preserve string fields inside array items
    const createdShots = buildRequestBody({
      modelName: 'klingO3_4k',
      flags: klingFlags,
      dynamicArgs: [],
      params: [
        'providerSettings.multiPrompt.0.prompt=123',
        'providerSettings.multiPrompt.0.duration=4',
      ],
    });
    expect(
      (
        createdShots.providerSettings as {
          multiPrompt: Array<{ prompt: unknown; duration: unknown }>;
        }
      ).multiPrompt
    ).toEqual([{ prompt: '123', duration: 4 }]);

    // 10. Repeated --prompt-image combining bare first frame + explicit last= assigns required `first` position
    const mixedFrames = buildRequestBody({
      modelName: 'klingO3_4k',
      flags: klingFlags,
      dynamicArgs: [
        '--prompt-image',
        'https://example.com/first.png',
        '--prompt-image',
        'last=https://example.com/last.png',
      ],
    });
    expect(mixedFrames.promptImage).toEqual([
      { uri: 'https://example.com/first.png', position: 'first' },
      { uri: 'https://example.com/last.png', position: 'last' },
    ]);

    // 11. Local filenames with `#` or leading `{` are inferred as media files (not truncated or rejected as JSON)
    const specialDir = createTempDir();
    const hashFile = path.join(specialDir, 'actor#1.png');
    const braceFile = path.join(specialDir, '{portrait}.png');
    fs.writeFileSync(hashFile, 'png');
    fs.writeFileSync(braceFile, 'png');
    const prevCwdSpecial = process.cwd();
    try {
      process.chdir(specialDir);
      const hashChar = buildRequestBody({
        modelName: 'act_two',
        flags: actTwoFlags,
        dynamicArgs: ['--character', 'actor#1.png'],
      });
      expect(hashChar.character).toEqual({ type: 'image', uri: 'actor#1.png' });

      const braceChar = buildRequestBody({
        modelName: 'act_two',
        flags: actTwoFlags,
        dynamicArgs: ['--character', '{portrait}.png'],
      });
      expect(braceChar.character).toEqual({ type: 'image', uri: '{portrait}.png' });
    } finally {
      process.chdir(prevCwdSpecial);
    }

    // 12. collectLocalMediaLocations walks nullable object schemas (`type: ["object", "null"]`)
    //     and ignores untyped `items: {}` arrays that have no schema media evidence
    const mediaTestSchema = {
      type: 'object',
      properties: {
        nullableGroup: {
          type: ['object', 'null'],
          properties: {
            cover: {
              type: 'string',
              pattern: '^data:image/.*',
            },
          },
        },
        untypedRecords: {
          type: 'array',
          items: {},
        },
      },
    };
    const foundLocations = collectLocalMediaLocations(
      {
        nullableGroup: { cover: './cover.png' },
        untypedRecords: [{ uri: './metadata.json' }],
      },
      mediaTestSchema
    );
    expect(foundLocations).toEqual([
      { path: ['nullableGroup', 'cover'], localPath: './cover.png', mediaType: 'image' },
    ]);

    // 13. Bare data:(image|video|audio)/... URIs infer media type on discriminated media-object flags
    const dataImgUri = 'data:image/png;base64,iVBORw0KGgo=';
    const dataVidUri = 'data:video/mp4;base64,AAAAIGZ0eXA=';
    const dataAudioUri = 'DATA:AUDIO/mpeg;base64,SUQzAw==';

    const actTwoDataImg = buildRequestBody({
      modelName: 'act_two',
      flags: actTwoFlags,
      dynamicArgs: ['--character', dataImgUri],
    });
    expect(actTwoDataImg.character).toEqual({ type: 'image', uri: dataImgUri });

    const actTwoDataVid = buildRequestBody({
      modelName: 'act_two',
      flags: actTwoFlags,
      dynamicArgs: ['--character', dataVidUri],
    });
    expect(actTwoDataVid.character).toEqual({ type: 'video', uri: dataVidUri });

    const multiMediaSchema = {
      type: 'object',
      properties: {
        asset: {
          oneOf: [
            {
              type: 'object',
              properties: {
                type: { const: 'image' },
                uri: { type: 'string', pattern: '^data:image/.*' },
              },
              required: ['type', 'uri'],
            },
            {
              type: 'object',
              properties: {
                type: { const: 'video' },
                uri: { type: 'string', pattern: '^data:video/.*' },
              },
              required: ['type', 'uri'],
            },
            {
              type: 'object',
              properties: {
                type: { const: 'audio' },
                uri: { type: 'string', pattern: '^data:audio/.*' },
              },
              required: ['type', 'uri'],
            },
          ],
        },
      },
    };
    const multiMediaFlags = buildFlagsFromFields(introspectSchema(multiMediaSchema));
    const audioDataBody = buildRequestBody({
      modelName: 'test-model',
      flags: multiMediaFlags,
      dynamicArgs: ['--asset', dataAudioUri],
    });
    expect(audioDataBody.asset).toEqual({ type: 'audio', uri: dataAudioUri });
  });

  it('splits invalid tag=uri prefixes when RHS is a media path/URI and wraps unreadable --input files in FlagParseError (DEV-509, DEV-510)', () => {
    const gen4Schema = realSchemas['text_to_image::gen4_image']!;
    const gen4Flags = buildFlagsFromFields(introspectSchema(gen4Schema));

    // Digit-leading tag with local media path splits into { tag: "1hut", uri: "out/huts.png" }
    const localTagBody = buildRequestBody({
      modelName: 'gen4_image',
      flags: gen4Flags,
      dynamicArgs: ['--reference-images', '1hut=out/huts.png'],
    });
    expect(localTagBody.referenceImages).toEqual([{ uri: 'out/huts.png', tag: '1hut' }]);

    // Digit-leading tag with remote URI also splits cleanly
    const remoteTagBody = buildRequestBody({
      modelName: 'gen4_image',
      flags: gen4Flags,
      dynamicArgs: ['--reference-images', '1hut=https://example.com/huts.png'],
    });
    expect(remoteTagBody.referenceImages).toEqual([
      { uri: 'https://example.com/huts.png', tag: '1hut' },
    ]);

    // Existing literal file whose filename contains `=` is NOT split
    const tmp = createTempDir();
    const literalFile = path.join(tmp, '1hut=photo.png');
    fs.writeFileSync(literalFile, Buffer.alloc(600, 1));
    const literalBody = buildRequestBody({
      modelName: 'gen4_image',
      flags: gen4Flags,
      dynamicArgs: ['--reference-images', literalFile],
    });
    expect(literalBody.referenceImages).toEqual([{ uri: literalFile }]);

    // Missing path-like prefixes containing `=` (./, ../, /, ~/) stay literal paths and never split onto another file
    for (const missingPathLike of [
      './missing=photo.png',
      '../missing=photo.png',
      '/nonexistent/dir=photo.png',
      '~/missing=photo.png',
    ]) {
      const pathLikeBody = buildRequestBody({
        modelName: 'gen4_image',
        flags: gen4Flags,
        dynamicArgs: ['--reference-images', missingPathLike],
      });
      expect(pathLikeBody.referenceImages).toEqual([{ uri: missingPathLike }]);
    }

    // DEV-510: loadInputJson produces clean FlagParseError messages for ENOENT and EISDIR
    const missingPath = path.join(tmp, 'does-not-exist.json');
    expect(() => loadInputJson(missingPath)).toThrow(FlagParseError);
    expect(() => loadInputJson(missingPath)).toThrow(`Input file not found: ${missingPath}`);
    expect(() => loadInputJson(tmp)).toThrow(FlagParseError);
    expect(() => loadInputJson(tmp)).toThrow(`Input path is a directory, not a file: ${tmp}`);
  });

  it('supports dot-path discriminator inference, bare/key=value shorthand, JSON, and conflict/ambiguity errors on discriminated object unions (DEV-506)', () => {
    const ttsSchema: JsonSchema = {
      type: 'object',
      required: ['promptText', 'voice'],
      properties: {
        promptText: { type: 'string' },
        voice: {
          oneOf: [
            {
              type: 'object',
              required: ['type', 'presetId'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', const: 'runway-preset' },
                presetId: { type: 'string', enum: ['Maya', 'Arjun', 'Serene', 'Bernard'] },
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
    const ttsFlags = buildFlagsFromFields(introspectSchema(ttsSchema));

    // Bare preset shorthand
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: ['--prompt-text', 'hello', '--voice', 'Maya'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Maya' });

    // `<discriminator>=<value>` shorthand for both variants
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: ['--prompt-text', 'hello', '--voice', 'runway-preset=Arjun'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Arjun' });
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: ['--prompt-text', 'hello', '--voice', 'custom=voice_abc123'],
      }).voice
    ).toEqual({ type: 'custom', id: 'voice_abc123' });

    // Dot-path flags automatically infer `type`
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: ['--prompt-text', 'hello', '--voice.preset-id', 'Bernard'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Bernard' });
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: ['--prompt-text', 'hello', '--voice.id', 'voice_custom_1'],
      }).voice
    ).toEqual({ type: 'custom', id: 'voice_custom_1' });

    // Raw JSON still works
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: [
          '--prompt-text',
          'hello',
          '--voice',
          '{"type":"runway-preset","presetId":"Serene"}',
        ],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Serene' });

    // Case-mismatch bare preset suggests exact enum casing
    expect(() =>
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: ['--prompt-text', 'hello', '--voice', 'maya'],
      })
    ).toThrow(/Did you mean "Maya"/);

    // Unknown bare preset gives actionable error listing shorthands and dot-path flags
    expect(() =>
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: ['--prompt-text', 'hello', '--voice', 'Rumbleton'],
      })
    ).toThrow(/--voice\.preset-id/);

    // Conflicting variant dot-path flags fail clearly
    expect(() =>
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: [
          '--prompt-text',
          'hello',
          '--voice.preset-id',
          'Maya',
          '--voice.id',
          'voice_1',
        ],
      })
    ).toThrow(/Conflicting options for --voice/);

    // Explicit discriminator conflicting with dot-path flag fails clearly
    expect(() =>
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        dynamicArgs: [
          '--prompt-text',
          'hello',
          '--voice.type',
          'custom',
          '--voice.preset-id',
          'Maya',
        ],
      })
    ).toThrow(/Conflicting options for --voice/);

    // Synthetic non-voice discriminated union with custom discriminator `kind` and shared `label`
    const syntheticSchema: JsonSchema = {
      type: 'object',
      properties: {
        exportTarget: {
          anyOf: [
            {
              type: 'object',
              required: ['kind', 'codec'],
              properties: {
                kind: { type: 'string', const: 'mp4' },
                codec: { type: 'string', enum: ['h264', 'h265', 'raw'] },
                label: { type: 'string' },
              },
            },
            {
              type: 'object',
              required: ['kind', 'fps'],
              properties: {
                kind: { type: 'string', const: 'gif' },
                fps: { type: 'integer', minimum: 1, maximum: 60 },
                codec: { type: 'string', enum: ['palette', 'raw'] },
                label: { type: 'string' },
              },
            },
          ],
        },
      },
    };
    const syntheticFlags = buildFlagsFromFields(introspectSchema(syntheticSchema));

    // Unique dot-path + shared property infers `kind: 'gif'`
    expect(
      buildRequestBody({
        modelName: 'synth',
        flags: syntheticFlags,
        dynamicArgs: ['--export-target.label', 'clip', '--export-target.fps', '24'],
      }).exportTarget
    ).toEqual({ kind: 'gif', label: 'clip', fps: 24 });

    // Shared property alone is ambiguous and fails clearly
    expect(() =>
      buildRequestBody({
        modelName: 'synth',
        flags: syntheticFlags,
        dynamicArgs: ['--export-target.label', 'clip'],
      })
    ).toThrow(/Ambiguous options for --export-target.*--export-target\.kind/);

    // Explicit discriminator resolves ambiguity
    expect(
      buildRequestBody({
        modelName: 'synth',
        flags: syntheticFlags,
        dynamicArgs: ['--export-target.kind', 'mp4', '--export-target.label', 'clip'],
      }).exportTarget
    ).toEqual({ kind: 'mp4', label: 'clip' });

    // Value-based disambiguation on shared enum property (`h264` only in `mp4`)
    expect(
      buildRequestBody({
        modelName: 'synth',
        flags: syntheticFlags,
        dynamicArgs: ['--export-target.codec', 'h264'],
      }).exportTarget
    ).toEqual({ kind: 'mp4', codec: 'h264' });

    // Bare shorthand on synthetic union (`h264` uniquely matches mp4, `gif=24` parses int)
    expect(
      buildRequestBody({
        modelName: 'synth',
        flags: syntheticFlags,
        dynamicArgs: ['--export-target', 'h264'],
      }).exportTarget
    ).toEqual({ kind: 'mp4', codec: 'h264' });
    expect(
      buildRequestBody({
        modelName: 'synth',
        flags: syntheticFlags,
        dynamicArgs: ['--export-target', 'gif=24'],
      }).exportTarget
    ).toEqual({ kind: 'gif', fps: 24 });
  });

  it('replaces existing --input/baseInput discriminated-object variants instead of shallow-merging stale keys', () => {
    const ttsSchema: JsonSchema = {
      type: 'object',
      required: ['promptText', 'voice'],
      properties: {
        promptText: { type: 'string' },
        voice: {
          oneOf: [
            {
              type: 'object',
              required: ['type', 'presetId'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', const: 'runway-preset' },
                presetId: { type: 'string', enum: ['Maya', 'Arjun', 'Serene', 'Bernard'] },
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
    const ttsFlags = buildFlagsFromFields(introspectSchema(ttsSchema));
    const customVoiceBase = {
      promptText: 'from input',
      voice: { type: 'custom', id: 'v1' },
    };

    // Bare shorthand replaces prior variant completely (drops stale `id`)
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        baseInput: customVoiceBase,
        dynamicArgs: ['--voice', 'Maya'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Maya' });

    // `<disc>=<val>` shorthand replaces prior variant completely
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        baseInput: customVoiceBase,
        dynamicArgs: ['--voice', 'runway-preset=Arjun'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Arjun' });

    // Raw JSON via parent flag replaces prior variant (both explicit and inferred discriminator)
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        baseInput: customVoiceBase,
        dynamicArgs: ['--voice', '{"type":"runway-preset","presetId":"Serene"}'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Serene' });
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        baseInput: customVoiceBase,
        dynamicArgs: ['--voice', '{"presetId":"Bernard"}'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Bernard' });

    // Direct `--param` object replaces prior variant and infers discriminator when omitted
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        baseInput: customVoiceBase,
        dynamicArgs: [],
        params: ['voice={"type":"runway-preset","presetId":"Maya"}'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Maya' });
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        baseInput: customVoiceBase,
        dynamicArgs: [],
        params: ['voice={"presetId":"Arjun"}'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Arjun' });

    // Actual `--input` JSON file replacement via bare shorthand
    const tmp = createTempDir();
    const inputPath = path.join(tmp, 'tts.json');
    fs.writeFileSync(inputPath, JSON.stringify(customVoiceBase));
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        inputFile: inputPath,
        dynamicArgs: ['--voice', 'Maya'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Maya' });

    // Dot-path override layered on top of parent flag still works cleanly
    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        baseInput: customVoiceBase,
        dynamicArgs: ['--voice', 'Maya', '--voice.preset-id', 'Arjun'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Arjun' });

    // Conflicting parent flag + incompatible dot-path flag is still caught
    expect(() =>
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        baseInput: customVoiceBase,
        dynamicArgs: ['--voice', 'Maya', '--voice.id', 'v2'],
      })
    ).toThrow(/Conflicting options for --voice/);

    // Conflicting keys inside raw JSON parent flag are caught
    expect(() =>
      buildRequestBody({
        modelName: 'eleven_multilingual_v2',
        flags: ttsFlags,
        baseInput: customVoiceBase,
        dynamicArgs: ['--voice', '{"type":"runway-preset","id":"v1"}'],
      })
    ).toThrow(/Conflicting options for --voice/);
  });

  it('supports bare, shorthand, and dot-path --voice on single-branch STS discriminated union (DEV-513)', () => {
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

    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_sts_v2',
        flags: stsFlags,
        dynamicArgs: ['--voice', 'Clint'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Clint' });

    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_sts_v2',
        flags: stsFlags,
        dynamicArgs: ['--voice.preset-id', 'Clint'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Clint' });

    expect(
      buildRequestBody({
        modelName: 'eleven_multilingual_sts_v2',
        flags: stsFlags,
        dynamicArgs: ['--voice', 'runway-preset=Clint'],
      }).voice
    ).toEqual({ type: 'runway-preset', presetId: 'Clint' });
  });
});
