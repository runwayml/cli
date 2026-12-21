#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_REPO = 'runwayml/cli';

export const HOMEBREW_ASSETS = [
  'runway-darwin-arm64',
  'runway-darwin-x64',
  'runway-linux-arm64',
  'runway-linux-x64',
];

const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function assertStableSemver(version) {
  if (typeof version !== 'string') {
    throw new Error('Version must be a string.');
  }
  const trimmed = version.trim();
  const normalized = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
  if (!STABLE_SEMVER_RE.test(normalized)) {
    throw new Error(
      `Invalid Homebrew formula version "${version}". Expected a stable SemVer release (MAJOR.MINOR.PATCH) without prerelease or build metadata.`
    );
  }
  return normalized;
}

export function assertSha256(hash, label = 'checksum') {
  if (typeof hash !== 'string') {
    throw new Error(`Invalid SHA-256 for ${label}: expected a 64-character hex string.`);
  }
  const normalized = hash.trim().toLowerCase();
  if (!SHA256_RE.test(normalized)) {
    throw new Error(`Invalid SHA-256 for ${label}: "${hash}". Expected 64 hex characters.`);
  }
  return normalized;
}

export function assertRepo(repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo.trim())) {
    throw new Error(`Invalid GitHub repository "${repo}". Expected "owner/repo".`);
  }
  return repo.trim();
}

export function parseSha256Sums(content) {
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error('SHA256SUMS content is empty.');
  }

  const parsed = {};
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      continue;
    }
    const match = /^(\S+)\s+(.+)$/.exec(line);
    if (!match) {
      throw new Error(`Malformed SHA256SUMS line ${i + 1}: "${line}"`);
    }
    const rawHash = match[1];
    const rawName = match[2].trim().replace(/^\*/, '').replace(/^\.\//, '');
    const assetName = path.posix.basename(rawName);
    const hash = assertSha256(rawHash, assetName || `line ${i + 1}`);

    if (parsed[assetName] !== undefined && parsed[assetName] !== hash) {
      throw new Error(`Conflicting SHA-256 entries for "${assetName}" in SHA256SUMS.`);
    }
    parsed[assetName] = hash;
  }

  const checksums = {};
  for (const asset of HOMEBREW_ASSETS) {
    if (!parsed[asset]) {
      throw new Error(`Missing SHA-256 checksum for required Homebrew asset "${asset}".`);
    }
    checksums[asset] = parsed[asset];
  }

  return checksums;
}

export function renderHomebrewFormula({ version, checksums, repo = DEFAULT_REPO }) {
  const cleanVersion = assertStableSemver(version);
  const cleanRepo = assertRepo(repo);

  if (!checksums || typeof checksums !== 'object') {
    throw new Error('Checksums object is required.');
  }

  const verified = {};
  for (const asset of HOMEBREW_ASSETS) {
    if (!checksums[asset]) {
      throw new Error(`Missing SHA-256 checksum for required Homebrew asset "${asset}".`);
    }
    verified[asset] = assertSha256(checksums[asset], asset);
  }

  const baseUrl = `https://github.com/${cleanRepo}/releases/download/v${cleanVersion}`;

  return [
    '# typed: false',
    '# frozen_string_literal: true',
    '',
    'class Runway < Formula',
    '  desc "Command-line interface for the Runway Public API"',
    `  homepage "https://github.com/${cleanRepo}"`,
    `  version "${cleanVersion}"`,
    '  license "Apache-2.0"',
    '',
    '  on_macos do',
    '    on_arm do',
    `      url "${baseUrl}/runway-darwin-arm64"`,
    `      sha256 "${verified['runway-darwin-arm64']}"`,
    '',
    '      def install',
    '        bin.install "runway-darwin-arm64" => "runway"',
    '      end',
    '    end',
    '',
    '    on_intel do',
    `      url "${baseUrl}/runway-darwin-x64"`,
    `      sha256 "${verified['runway-darwin-x64']}"`,
    '',
    '      def install',
    '        bin.install "runway-darwin-x64" => "runway"',
    '      end',
    '    end',
    '  end',
    '',
    '  on_linux do',
    '    on_arm do',
    `      url "${baseUrl}/runway-linux-arm64"`,
    `      sha256 "${verified['runway-linux-arm64']}"`,
    '',
    '      def install',
    '        bin.install "runway-linux-arm64" => "runway"',
    '      end',
    '    end',
    '',
    '    on_intel do',
    `      url "${baseUrl}/runway-linux-x64"`,
    `      sha256 "${verified['runway-linux-x64']}"`,
    '',
    '      def install',
    '        bin.install "runway-linux-x64" => "runway"',
    '      end',
    '    end',
    '  end',
    '',
    '  test do',
    '    assert_match version.to_s, shell_output("#{bin}/runway --version")',
    '  end',
    'end',
    '',
  ].join('\n');
}

export function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      version: { type: 'string' },
      repo: { type: 'string', default: DEFAULT_REPO },
    },
    strict: true,
    allowPositionals: false,
  });

  if (positionals.length > 0) {
    throw new Error(`Unexpected positional argument: ${positionals[0]}`);
  }
  if (!values.version) {
    throw new Error('Missing required option --version <X.Y.Z>.');
  }

  return {
    version: values.version,
    repo: values.repo ?? DEFAULT_REPO,
  };
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const rawSums = fs.readFileSync(0, 'utf8');
  const checksums = parseSha256Sums(rawSums);
  const formula = renderHomebrewFormula({
    version: args.version,
    checksums,
    repo: args.repo,
  });
  process.stdout.write(formula);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    process.exit(1);
  }
}
