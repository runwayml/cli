import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertRepo,
  assertSha256,
  assertStableSemver,
  HOMEBREW_ASSETS,
  parseCliArgs,
  parseSha256Sums,
  renderHomebrewFormula,
} from '../scripts/render-homebrew-formula.mjs';
import { createTempDir } from './helpers.js';

const SAMPLE_CHECKSUMS = {
  'runway-darwin-arm64': 'a'.repeat(64),
  'runway-darwin-x64': 'b'.repeat(64),
  'runway-linux-arm64': 'c'.repeat(64),
  'runway-linux-x64': 'd'.repeat(64),
};

const SAMPLE_SHA256SUMS = [
  `${SAMPLE_CHECKSUMS['runway-darwin-arm64']}  runway-darwin-arm64`,
  `${SAMPLE_CHECKSUMS['runway-darwin-x64']}  *runway-darwin-x64`,
  `${SAMPLE_CHECKSUMS['runway-linux-x64']}  ./runway-linux-x64`,
  `${SAMPLE_CHECKSUMS['runway-linux-arm64']}  runway-linux-arm64`,
  `${'e'.repeat(64)}  runway-windows-x64.exe`,
  '',
].join('\n');

function hasRuby(): boolean {
  try {
    execFileSync('ruby', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('render-homebrew-formula', () => {
  it('renders a valid Homebrew formula for all 4 macOS/Linux targets and passes ruby -c', () => {
    const checksums = parseSha256Sums(SAMPLE_SHA256SUMS);
    expect(checksums).toEqual(SAMPLE_CHECKSUMS);

    const formula = renderHomebrewFormula({ version: '0.2.1', checksums });

    expect(formula).toContain('class Runway < Formula');
    expect(formula).toContain('desc "Command-line interface for the Runway Public API"');
    expect(formula).toContain('homepage "https://github.com/runwayml/cli"');
    expect(formula).toContain('version "0.2.1"');
    expect(formula).toContain('license "Apache-2.0"');

    for (const asset of HOMEBREW_ASSETS) {
      expect(formula).toContain(
        `url "https://github.com/runwayml/cli/releases/download/v0.2.1/${asset}"`
      );
      expect(formula).toContain(`sha256 "${SAMPLE_CHECKSUMS[asset]}"`);
      expect(formula).toContain(`bin.install "${asset}" => "runway"`);
    }

    expect(formula).not.toContain('windows');
    expect(formula).toContain('on_macos do');
    expect(formula).toContain('on_linux do');
    expect(formula).toContain('on_arm do');
    expect(formula).toContain('on_intel do');
    expect(formula).toContain('assert_match version.to_s, shell_output("#{bin}/runway --version")');

    if (hasRuby()) {
      const dir = createTempDir();
      const formulaPath = path.join(dir, 'runway.rb');
      fs.writeFileSync(formulaPath, formula, 'utf8');
      const output = execFileSync('ruby', ['-c', formulaPath], { encoding: 'utf8' });
      expect(output).toContain('Syntax OK');
    }
  });

  it('strictly validates stable SemVer versions and rejects prereleases, build metadata, and malformed strings', () => {
    expect(assertStableSemver('0.1.0')).toBe('0.1.0');
    expect(assertStableSemver('v1.12.3')).toBe('1.12.3');

    for (const bad of [
      '',
      '0.1',
      '01.2.3',
      '1.02.3',
      '1.2.03',
      'vv1.2.3',
      '1.2.3-beta.1',
      '1.2.3-rc.1',
      '1.2.3+build.1',
      '1.2.3-alpha+001',
      '1.2.3"\nputs "pwn',
    ]) {
      expect(() => assertStableSemver(bad)).toThrow(/Invalid Homebrew formula version/);
    }
  });

  it('strictly validates SHA-256 checksums, missing assets, malformed lines, and conflicting duplicates', () => {
    expect(assertSha256('A'.repeat(64))).toBe('a'.repeat(64));
    expect(() => assertSha256('not-a-sha')).toThrow(/Invalid SHA-256/);
    expect(() => assertSha256('a'.repeat(63))).toThrow(/Invalid SHA-256/);
    expect(() => assertSha256(`${'a'.repeat(63)}g`)).toThrow(/Invalid SHA-256/);

    expect(() => parseSha256Sums('')).toThrow(/empty/);
    expect(() => parseSha256Sums('invalid-line-without-whitespace')).toThrow(/Malformed/);

    const missingLinux = [
      `${'a'.repeat(64)}  runway-darwin-arm64`,
      `${'b'.repeat(64)}  runway-darwin-x64`,
      `${'c'.repeat(64)}  runway-linux-arm64`,
    ].join('\n');
    expect(() => parseSha256Sums(missingLinux)).toThrow(/runway-linux-x64/);

    const conflicting = [SAMPLE_SHA256SUMS, `${'f'.repeat(64)}  runway-darwin-arm64`].join('\n');
    expect(() => parseSha256Sums(conflicting)).toThrow(/Conflicting SHA-256/);

    expect(() =>
      renderHomebrewFormula({
        version: '0.1.0',
        checksums: { 'runway-darwin-arm64': 'a'.repeat(64) },
      })
    ).toThrow(/Missing SHA-256 checksum/);

    expect(assertRepo('runwayml/cli')).toBe('runwayml/cli');
    expect(() => assertRepo('https://evil.example/a/b')).toThrow(/Invalid GitHub repository/);
  });

  it('runs end-to-end as a CLI filter reading SHA256SUMS from stdin and writing Formula/runway.rb to stdout', () => {
    const scriptPath = path.resolve('scripts/render-homebrew-formula.mjs');
    const rendered = execFileSync(process.execPath, [scriptPath, '--version', '1.0.0'], {
      input: SAMPLE_SHA256SUMS,
      encoding: 'utf8',
    });

    expect(rendered).toContain('version "1.0.0"');
    expect(rendered).toContain(`sha256 "${SAMPLE_CHECKSUMS['runway-linux-arm64']}"`);

    if (hasRuby()) {
      const dir = createTempDir();
      const outPath = path.join(dir, 'runway.rb');
      fs.writeFileSync(outPath, rendered, 'utf8');
      expect(execFileSync('ruby', ['-c', outPath], { encoding: 'utf8' })).toContain('Syntax OK');
    }

    expect(() => parseCliArgs([])).toThrow(/--version/);
    expect(() => parseCliArgs(['--bogus'])).toThrow(/Unknown option/);
  });
});
