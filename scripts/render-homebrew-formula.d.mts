export declare const DEFAULT_REPO: string;
export declare const HOMEBREW_ASSETS: readonly [
  'runway-darwin-arm64',
  'runway-darwin-x64',
  'runway-linux-arm64',
  'runway-linux-x64',
];

export type HomebrewAssetName = (typeof HOMEBREW_ASSETS)[number];
export type HomebrewChecksums = Record<HomebrewAssetName, string>;

export declare function assertStableSemver(version: string): string;
export declare function assertSha256(hash: string, label?: string): string;
export declare function assertRepo(repo: string): string;
export declare function parseSha256Sums(content: string): HomebrewChecksums;
export declare function renderHomebrewFormula(opts: {
  version: string;
  checksums: Partial<Record<string, string>>;
  repo?: string;
}): string;
export declare function parseCliArgs(argv: string[]): {
  version: string;
  repo: string;
};
