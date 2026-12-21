# Runway CLI

The official command-line interface for the [Runway Public API](https://docs.dev.runwayml.com).

**What you can do:**

- Generate video, images, audio, and 3D meshes directly from your terminal
- Pass local media files as inputs with automatic upload
- Browse models, live parameters, and credit pricing available to your workspace
- Track task progress, download outputs, or cancel running tasks
- Script pipelines and agent workflows with structured JSON output and named profiles

[API Docs](https://docs.dev.runwayml.com) · [Developer Portal](https://dev.runwayml.com) · [GitHub Issues](https://github.com/runwayml/cli/issues)

## Installation

### Homebrew (macOS & Linux)

```bash
brew install runwayml/tap/runway
```

To upgrade or uninstall:

```bash
brew upgrade runwayml/tap/runway
brew uninstall runway
```

### npm / npx (Node.js >= 20)

```bash
npm install -g @runwayml/cli
```

Or run without installing globally:

```bash
npx @runwayml/cli --help
```

### Standalone binary (macOS 13+ & glibc Linux)

Install a precompiled binary (with SHA-256 verification) from [GitHub Releases](https://github.com/runwayml/cli/releases). Prebuilt binaries support **macOS 13+** (Apple Silicon and Intel) and **glibc 2.17+ Linux** (ARM64, and x86-64 CPUs with SSE4.2). _(Alpine/musl Linux users should install via npm; Windows users can install via npm or download `runway-windows-x64.exe` directly from GitHub Releases.)_

```bash
curl -fsSL https://raw.githubusercontent.com/runwayml/cli/main/install.sh | sh
```

Optional installer environment overrides:

- `RUNWAY_VERSION` — install a specific release tag such as `v0.1.0` (default: `latest`)
- `RUNWAY_INSTALL_DIR` — target directory (default: `~/.local/bin`)
- `RUNWAY_CLI_REPO` — GitHub `owner/repo` (default: `runwayml/cli`)

To uninstall the standalone binary:

```bash
curl -fsSL https://raw.githubusercontent.com/runwayml/cli/main/uninstall.sh | sh
```

If you installed to a custom directory, pass the same `RUNWAY_INSTALL_DIR` override to the uninstaller (and optionally `--purge` to remove local config and cache files):

```bash
curl -fsSL https://raw.githubusercontent.com/runwayml/cli/main/uninstall.sh | RUNWAY_INSTALL_DIR=/custom/bin sh -s -- --purge
```

### Building from source

Requires **Node.js 22.18+** (24.11+ on Node 24) to install development dependencies (`tsup` and `vitest`) and build from source (the compiled CLI runs on Node.js >= 20).

```bash
git clone https://github.com/runwayml/cli.git
cd cli
npm install
npm run build
```

Run directly with Node:

```bash
node dist/index.js --help
```

Or link the `runway` command onto your `PATH`:

```bash
npm link
runway --help
```

_(Run `npm unlink -g @runwayml/cli` when you want to remove the local link.)_

## Quickstart

```bash
# 1. Sign in with your Runway API key
runway auth login

# 2. List models and pricing available to your workspace
runway models list

# 3. Generate a video and download the result
runway generate text-to-video --model gen4.5 \
  --prompt-text "A lighthouse in coastal fog as waves crash against the rocks, 35mm film" \
  --ratio 1280:720 \
  --duration 5 \
  -o output.mp4
```

## Commands

### Authentication & Profiles

Credentials are verified against the Runway API on login and saved to your local Runway config file.

```bash
# Interactive masked prompt (updates the active profile, or "default" if none is active)
runway auth login

# Non-interactive login via stdin (recommended for CI/scripts)
printf '%s' "$MY_KEY" | runway auth login --api-key-stdin

# Non-interactive login via flag with a custom base URL
runway auth login --api-key "$MY_KEY" --base-url https://api.dev.runwayml.com

# Add or update a named profile explicitly
runway auth login --profile work

# List configured profiles (* marks the active profile)
runway auth list

# Switch the default active profile
runway auth use work

# Inspect active profile, auth source, masked key, base URL, and credit balance
runway auth status

# Remove a stored profile from local configuration
runway auth logout
runway auth logout --profile work
```

**Credential precedence:**

- **Profile selection:** `--profile <name>` > `RUNWAY_PROFILE` > active profile > `"default"`
- **API key:** explicit `--profile <name>` > `RUNWAYML_API_SECRET` > active stored profile
- **Base URL:** `RUNWAYML_BASE_URL` > stored profile base URL > `https://api.dev.runwayml.com`
- **API version:** `RUNWAYML_API_VERSION` > stored profile API version > `2024-11-06`

### Models

The CLI reflects the models, parameters, and pricing available to your workspace and caches them locally.

```bash
# List available models
runway models list

# Filter by medium (video | image | audio | mesh) or endpoint
runway models list --medium video --endpoint image-to-video

# Include models gated on your workspace (add --json to see gating reasons)
runway models list --all

# Inspect endpoints, pricing, and parameters for a specific model
runway models describe gen4_image
runway models describe gen4.5 --endpoint text-to-video

# Refresh the local model cache
runway models refresh
```

### Generating Media

```text
runway generate [endpoint] --model <model> [model-specific flags...]
```

If `[endpoint]` is omitted, it is inferred automatically whenever `--model` maps to a single available endpoint. When a model supports multiple endpoints (for example, `gen4.5` on both `text-to-video` and `image-to-video`), pass the endpoint slug explicitly.

- **Discover live model flags:** Run `runway generate [endpoint] --model <model> --help` to see all supported flags, allowed values, defaults, and credit pricing for that model.
- **Flag syntax:** Both `--kebab-case` and `--camelCase` flags are accepted. Booleans also support `--no-<flag>` (e.g. `--no-audio`). Nested object fields use dot-paths (e.g. `--content-moderation.public-figure-threshold low`). Array flags can be repeated (e.g. `--reference-image ./ref1.png --reference-image ./ref2.png`, or positioned shorthand like `--prompt-image first=./start.png --prompt-image last=./end.png`).
- **Local media inputs:** Pass a local file path to any image, video, audio, or 3D mesh input field and the CLI uploads it automatically before submitting your generation.
- **JSON input & parameter overrides:**
  - `--input <file|->` loads a base JSON request body from a file or stdin (`-`); CLI flags override fields from `--input`.
  - `--param <key=value>` sets arbitrary or deeply nested parameters (repeatable, e.g. `--param seed=42`).
- **Execution & output options:**
  - `-o, --output <path>` downloads generated outputs to a file or directory (auto-numbering multiple outputs when given a file path). Cannot be combined with `--no-wait`.
  - `--wait` / `--no-wait` controls whether the CLI waits for completion (default: `--wait`; `--no-wait` prints the task ID and returns immediately).
  - `--timeout <seconds>` sets the maximum wait time in whole seconds (default: `600`).
  - `--tag <tag>` attaches usage tags to the generation request (repeatable).
  - `--dry-run` validates your inputs locally and prints the resolved request body without uploading files or submitting a task.
  - `--no-validate` skips local validation and sends the request directly to the API.

```bash
# Preview a validated request without uploading or submitting
runway generate image-to-video --model gen4.5 \
  --prompt-image ./frame.png \
  --prompt-text "Gentle camera pan across the horizon" \
  --ratio 1280:720 \
  --duration 5 \
  --dry-run

# Submit asynchronously with usage tags
runway generate --model gen4_image \
  --prompt-text "Studio product photo of a ceramic mug" \
  --ratio 1024:1024 \
  --tag project:demo \
  --no-wait

# Pipe a JSON body from stdin and override a field via flag
echo '{"promptText":"Neon city rain","ratio":"1024:1024"}' \
  | runway generate --model gen4_image --input - --seed 42
```

### Tasks

Inspect, resume waiting on, download outputs from, or cancel/delete generation tasks. Pressing `Ctrl+C` while waiting or downloading detaches cleanly and prints recovery commands (`tasks get` / `tasks wait` / `tasks cancel`).

```bash
# Check the current status and details of a task
runway tasks get <task-id>

# Wait for a task to finish and download outputs
runway tasks wait <task-id> -o ./outputs/ --timeout 900

# Cancel a running/pending task, or delete a completed task record
runway tasks cancel <task-id>
```

## Scripting & Automation

Every command supports global output and diagnostic options (accepted either before or after the subcommand):

| Flag                    | Behavior                                                                                                                                |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `--format <text\|json>` | Explicitly choose `text` or `json` output. Defaults to `text` on a TTY and **`json` automatically when stdout is piped** (non-TTY).     |
| `--json`                | Shorthand for `--format json`. Keeps `stdout` strictly parseable JSON and suppresses progress output on `stderr`.                       |
| `-q, --quiet`           | Suppresses spinners, progress lines, and extra notices on `stderr` while keeping `stdout` intact.                                       |
| `--debug`               | Prints HTTP request/response timing and diagnostic details to `stderr` (API keys, authorization headers, and signed URLs are redacted). |
| `--profile <name>`      | Selects a named auth profile for this command (overrides `RUNWAYML_API_SECRET` and `RUNWAY_PROFILE`).                                   |

Example pipeline:

```bash
# Piped stdout automatically emits clean JSON
runway models list --medium image | jq '.[].model'

# Submit, capture the task ID, then wait and download quietly
TASK_ID="$(runway generate --model gen4_image --prompt-text "sunset" --ratio 1024:1024 --no-wait | jq -r '.id')"
runway tasks wait "$TASK_ID" -o ./sunset.png --quiet
```

### Exit Codes

| Code  | Meaning                                                                                                                                                                      |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`   | Command succeeded (including `--help`, `--version`, and `--dry-run`).                                                                                                        |
| `1`   | General error (invalid CLI flags, validation failure, authentication error, API failure, `FAILED`/`CANCELLED` task, or output download failure).                             |
| `4`   | Task polling timed out (`--timeout` exceeded). In `--json` mode, `{ id, status?, timedOut: true }` is written to `stdout` (`status` is omitted if no poll response arrived). |
| `130` | Interrupted by `Ctrl+C` (`SIGINT`) during interactive login, task polling, or output download.                                                                               |

## Configuration & Environment Variables

- **Config file:** `$RUNWAY_CONFIG_DIR/config.json`, or `$XDG_CONFIG_HOME/runway/config.json`, or `~/.config/runway/config.json`
- **Cache directory:** `$RUNWAY_CACHE_DIR`, or `$XDG_CACHE_HOME/runway-cli`, or `~/.cache/runway-cli`

| Variable                 | Description                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `RUNWAYML_API_SECRET`    | Runway API key. Overrides `RUNWAY_PROFILE` and the default stored profile (explicit `--profile` still wins). |
| `RUNWAY_PROFILE`         | Named auth profile to use when `--profile` is not passed.                                                    |
| `RUNWAYML_BASE_URL`      | Override the API base URL (default: `https://api.dev.runwayml.com`).                                         |
| `RUNWAYML_API_VERSION`   | Override the Runway API version (default: `2024-11-06`).                                                     |
| `RUNWAY_CONFIG_DIR`      | Override the config directory (default: `$XDG_CONFIG_HOME/runway` or `~/.config/runway`).                    |
| `RUNWAY_CACHE_DIR`       | Override the cache directory (default: `$XDG_CACHE_HOME/runway-cli` or `~/.cache/runway-cli`).               |
| `XDG_CONFIG_HOME`        | Base directory used for the default config path (`$XDG_CONFIG_HOME/runway`).                                 |
| `XDG_CACHE_HOME`         | Base directory used for the default cache path (`$XDG_CACHE_HOME/runway-cli`).                               |
| `RUNWAY_NO_UPDATE_CHECK` | Set to any truthy value (e.g. `1`) to disable the non-blocking 24h update check.                             |
| `NO_UPDATE_NOTIFIER`     | Standard opt-out env var; disables the update check when truthy.                                             |
| `CI`                     | When truthy, automatically suppresses update checks.                                                         |

**HTTP proxies:** Node.js `fetch` ignores `HTTPS_PROXY` / `HTTP_PROXY` by default. On Node.js 24+ (or 22.21+), set `NODE_USE_ENV_PROXY=1` to route requests through your configured proxy.

## Development

Requires **Node.js 22.18+** (24.11+ on Node 24), plus [Bun](https://bun.sh) if compiling standalone binaries locally.

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run check       # Biome lint & format check (npm run format to auto-fix)
npm test            # Vitest test suite
npm run build       # Bundle ESM CLI to dist/index.js via tsup
npm pack --dry-run  # Preview published npm tarball contents
```

Standalone binaries (requires Bun; outputs to `dist-bin/` so `dist/` stays clean for npm packaging):

```bash
npm run build:binary    # Current platform -> dist-bin/runway
npm run build:binaries  # All release targets (darwin arm64/x64, linux x64/arm64, windows x64)
```

## Contributing

Bug reports, feature requests, and pull requests are welcome. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for local setup, scripts, and pull request guidelines.

## License

Licensed under the [Apache License 2.0](LICENSE).
