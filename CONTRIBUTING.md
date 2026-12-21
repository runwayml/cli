# Contributing to Runway CLI

Thank you for your interest in contributing to the Runway CLI.

## Reporting Bugs & Proposing Features

- Open an issue on [GitHub Issues](https://github.com/runwayml/cli/issues) to report a bug or suggest a feature.
- For bug reports, include your OS, Node.js version, the command you ran (with any API keys redacted), and the observed vs. expected output.
- For larger changes or new features, please open an issue first to discuss the design before submitting a pull request.

## Prerequisites

- **Node.js 22.18+** (24.11+ on Node 24) to install dev dependencies and build from source (the compiled CLI runs on Node.js >= 20)
- **npm**

## Local Setup

```bash
git clone https://github.com/runwayml/cli.git
cd cli
npm install
npm run build
```

Optionally link the `runway` binary onto your `PATH` for local testing:

```bash
npm link
runway --help
```

## Available Scripts

| Script               | Description                                   |
| -------------------- | --------------------------------------------- |
| `npm run dev`        | Build the CLI in watch mode                   |
| `npm run build`      | Build the CLI bundle to `dist/index.js`       |
| `npm run typecheck`  | Run TypeScript type checking (`tsc --noEmit`) |
| `npm test`           | Run the Vitest test suite once                |
| `npm run test:watch` | Run Vitest in watch mode                      |
| `npm run check`      | Run Biome lint and format checks              |
| `npm run lint`       | Run Biome linter only                         |
| `npm run format`     | Auto-format files with Biome                  |

## Pull Requests

1. Create a focused branch off `main` for your change.
2. Add or update unit tests covering new behavior or bug fixes.
3. Run the full verification suite (matching `.github/workflows/ci.yml`) before opening your PR:

```bash
npm run typecheck && npm run check && npm test && npm run build
```

4. Open a pull request against `main` and fill out the pull request template (`.github/pull_request_template.md`) with a concise summary of **What** changed and **Why**.

## License

By contributing to this repository, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
