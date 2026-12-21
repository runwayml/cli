import pkg from '../package.json' with { type: 'json' };

export const CLI_NAME: string = pkg.name;
export const CLI_VERSION: string = pkg.version;
export const CLI_REPO = 'runwayml/cli';
