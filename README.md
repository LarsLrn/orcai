<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/app/src/static/branding/text_white.svg">
    <source media="(prefers-color-scheme: light)" srcset="apps/app/src/static/branding/text_black.svg">
    <img src="apps/app/src/static/branding/text_black.svg" alt="OrcAI" width="320">
  </picture>
</p>

# OrcAI

> [!WARNING]
> OrcAI is still in active development and is not yet ready for production use.

## Overview

OrcAI is a self-hostable platform for building governed AI bots around curated knowledge. Individuals, specialist teams, educators, and research groups can upload files, prepare and index them, compose reusable bots, control access, and ground responses through retrieval-augmented generation (RAG).

## Core Capabilities

- AI-assisted chat grounded in course content
- Asset preparation for PDFs, Office files, and images
- Semantic retrieval with Qdrant-backed vector search
- Bot features: Generative UI for structured results such as checklists in the answer, web search, and questions and quizzes the bot asks in the chat
- Course and invitation-based access control
- Background jobs for asset preparation
- S3-compatible object storage for uploaded and prepared assets
- Optional observability with Umami and OpenTelemetry
- German and English localisation support

## Stack

### Application

- React 19
- TanStack Start
- TanStack Router / Query / Form
- Tailwind CSS 4
- Base UI (shadcn)
- TipTap

### Backend

- Bun
- oRPC
- Better Auth
- Drizzle ORM
- PostgreSQL
- SpiceDB
- Qdrant
- pg-boss

### AI and Extraction

- AI SDK
- OpenAI-compatible model endpoint
- Kreuzberg text extraction
- PgBoss workers

## Development Workflows

### Per-worktree dev stack (recommended)

`bun run stack` gives every checkout, including each git worktree, its own Docker Compose project for PostgreSQL, SeaweedFS, Qdrant, and SpiceDB. Ports are chosen per worktree and written to a gitignored `.env`, so several checkouts and agents can run side by side without colliding.

Prerequisites:
- Bun `>=1.3.10`
- Docker with Compose v2

Steps:

```bash
bun install --frozen-lockfile
bun run stack up      # start infrastructure, write .env, apply migrations and SpiceDB schema
bun run stack dev     # app dev server on the port stored in .env
```

Useful commands:
- `bun run stack status`: container state and a probe per service
- `bun run stack reset`: empty every store of the stack, leaving containers and `.env` in place (asks first; refuses while an app is listening on the stack's port)
- `bun run stack e2e`: install the pinned Chromium, build the production images, reset, then run the end-to-end suite against them and the integration tier (`bun run e2e` is an alias, asks first)
- `bun run stack build`: build the app, docs, and workers production images for this stack
- `bun run test:integration`: run the integration tier against the stack
- `bun run stack dev --all`: app, workers, and docs together
- `bun run stack workers` / `bun run stack web`: workers or docs site only
- `bun run stack migrate`: reapply migrations and the SpiceDB schema
- `bun run stack exec -- <command>`: run anything with the stack environment, for example `bun run stack exec -- bun run --filter @orcai/db generate`
- `bun run stack logs [service]`: follow infrastructure logs
- `bun run stack env --reset`: regenerate `.env` with fresh ports and secrets
- `bun run stack down --volumes`: stop the stack and delete its data (asks first)

Notes:
- `stack up` is idempotent and reuses an existing `.env`.
- The app and docs dev servers run Vite with `bun --bun`, so development runs on Bun like production, even where Node.js is installed.
- `stack reset`, `stack e2e` without `--no-reset`, and `stack down --volumes` are potentially destructive in the current environment and ask for confirmation first.
- Machine-wide overrides belong in `~/.config/orcai/dev.env` (or the file named by `ORCAI_DEV_ENV_FILE`). They are merged whenever `.env` is created.
- `stack up` and `stack reset` seed a placeholder embedding setting (`http://127.0.0.1:11434/v1`, model `baai/bge-m3`, 1024 dimensions) unless one is stored. Change it to a real endpoint on the instance Settings page (`/instance/settings`).
- `bun run stack --name <name> --env-file <path> up` starts an additional independent stack, which is how you run end-to-end tests without touching this worktree's dev data.
- [Paseo](https://github.com/getpaseo/paseo) workspaces run `bun install` and `bun run stack up` automatically on creation and `bun run stack down --volumes --yes` when archived, see `paseo.json`.
- Workers on the host need Tesseract with the `eng` (and optionally `deu`) language packs for OCR.
- Unit tests (`bun run test`) never touch the stack. Each test file runs isolated in a pool of worker processes (`bun test --parallel`), so `mock.module` and DOM globals stay within their file.
- Integration tests (`*.integration.ts`, `bun run test:integration`) test modules against the stack's real PostgreSQL and SpiceDB. They create their own organisations and users under unique ids and coexist with dev data, so they need no reset. `@orcai/testing` provides `integrationRuntime()` with the app's DB and SpiceDB layers and the `createUser` and `createOrganization` factories, and `@orcai/pg-boss/testing` a pg-boss in a schema of the file's own for files that enqueue jobs. The runtime refuses to start before the instance is initialised (through `/init` or a `stack e2e` run), because test rows would lock first-run setup. Tests await a call and then assert on `rejection(promise)` or `reasonOf(promise)`. A Biome plugin rejects `.rejects`, `.resolves` and `expect(async ...)` in these files, because under `bun test` they can stall a SpiceDB response.

### End-to-end tests

The end-to-end suite is Playwright Test on the host, Chromium only, in the `apps/e2e` workspace package. It runs against this worktree's stack and resets that stack's data before a full run, so a run wipes the worktree's database, object storage, vector collections, and authorisation relationships.

```bash
bun run stack e2e                              # reset, then the whole suite
bun run e2e                                    # root alias
bun run stack e2e -- --grep auth               # one area
bun run stack e2e -- --ui                      # Playwright UI mode
bun run stack e2e --no-reset -- --grep smoke   # fast iteration on existing data
bun run stack e2e --no-integration             # Playwright only
bun run stack e2e --no-build                   # reuse the images already built
bun run stack e2e --pipeline                   # pipeline specs, with workers
```

Everything after `--` is passed to Playwright. After Playwright, whatever its result, the run executes the integration tier on the same stack; the run fails if either does.

Notes:
- The app is served at `http://localhost:<PORT>` (`BETTER_AUTH_URL`), because WebAuthn refuses an IP address as the passkey relying party; the servers bind 127.0.0.1, and `stack e2e` uses that origin even when an older `.env` names `127.0.0.1`.
- The application under test is the production images. `stack e2e` builds the app and docs images (app and workers for `--pipeline`) from the `docker-compose.yaml` build definitions with `docker buildx bake`, tags them `<stack>-app`, `<stack>-web`, and `<stack>-workers`, and Playwright runs them on the host network with the stack environment. The run sets `BETTER_AUTH_RATE_LIMIT=false`, because every request comes from loopback. With `--no-reset`, a `bun run stack dev` already listening on the stack's port is reused, so local iteration needs no rebuild. A reset refuses while an app is listening, because a running server keeps stale state in memory; stop it first or pass `--no-reset`.
- The app's logs go to `apps/e2e/logs/app.log`, not the console. With `--pipeline`, `stack e2e` saves the workers container's standard output and error to `apps/e2e/logs/workers.log` once Playwright ends. When Playwright fails, `stack e2e` also saves the PostgreSQL and SpiceDB logs there.
- A Playwright `setup` project initialises the reset instance through the first-run UI with a well-known admin, then saves the mock inference server as the embedding endpoint on the Settings page. There is no separate seed step.
- Locators use roles and accessible names read from `apps/app/messages/en.json` through `apps/e2e/fixtures/messages.ts`, so specs follow the copy. See [Development docs: Localisation](apps/web/content/docs/development/localisation.mdx).
- Each Playwright worker creates its own organisations and users through the public API, so specs run in parallel without sharing data.
- Specs open pages through the fixtures (`page`, `pageAs`, `pageForSession`, `newContext`), never the browser itself. A test fails when one of its pages throws an uncaught error, which includes a React hydration mismatch.
- A mock OpenAI-compatible inference server (`@orcai/ai/testing`, started by `apps/e2e/fixtures/inference/serve.ts`) runs on `E2E_INFERENCE_PORT` for the whole suite and serves the embeddings (model `e2e-mock-embedding`, 1024 dimensions). Specs that configure a provider use the `inference` fixture, a mock of their worker's on an ephemeral port. No run reaches a real provider. The mock's own contract tests are unit tests in `packages/ai/test`.
- To keep your dev data, run the suite against a second stack: `bun run stack --name <name>-e2e --env-file .env.e2e up`, then the same command with those flags.
- Only `bun run stack e2e --pipeline` starts the background workers (polling every 0.5 s) and runs the upload-to-citation specs in `apps/e2e/tests/pipeline`; every other run has no preparation queues, so uploads end up failed. A full local run is `bun run stack e2e`, then `bun run stack e2e --pipeline`.
- GitHub Actions builds the images once in an `e2e images` job, with layers cached in the GitHub Actions cache, and every shard loads and runs them. It uses the pinned workspace Playwright, splits the suite across three shards, runs the pipeline specs and then the integration tier in a job of their own, fails on flaky retries, uploads each failing shard's report with its `apps/e2e/logs`, and uploads the JUnit durations of every job (`reports/`). Pull requests that only change `apps/web/content`, the root `LICENSE`, or Markdown outside `apps/app`, `apps/workers`, and `packages` skip the shards; the required `e2e` check still passes.

For the e2e workflow and fixture contract, see [Development docs: End-To-End Tests](apps/web/content/docs/development/testing.mdx).

### Devcontainer

The repository ships with a VS Code devcontainer based on `.devcontainer/devcontainer.json` and `.devcontainer/docker-compose.dev.yaml`.

Prerequisites:
- Docker
- VS Code with the Dev Containers extension

Steps:
1. Open the repository in VS Code.
2. Run `Dev Containers: Reopen in Container`.
3. Wait for `bun install --frozen-lockfile` and the post-create step, which writes `.devcontainer/.env` once.
4. Start the app, documentation site, and workers with `bun run dev:all`. The app listens on port 3000 and the docs on 3001.
5. Open [http://localhost:3000](http://localhost:3000).

What starts automatically:
- PostgreSQL
- SeaweedFS
- Qdrant
- SpiceDB
- Workspace dependency install
- Database migrations
- SpiceDB schema migration
- A Bun workspace container with the repository mounted

Notes:
- The container never reads the checkout's `.env`, which belongs to `bun run stack`. Service addresses and dev credentials are fixed in the Compose override.
- `.devcontainer/.env` holds the secrets and the ports, and overrides Compose values. Put `SMTP_*` and `OTEL_*` there, then restart `bun run dev:all`. If VS Code forwards SeaweedFS to a port other than 8333, set `S3_PUBLIC_ENDPOINT` there.
- Deleting `.devcontainer/.env` and running `bun scripts/devcontainer-env.ts` makes new secrets. Stored provider keys become unreadable and sessions end.
- `bun run dev`, `dev:all` and `bun run stack workers|web|exec|migrate` work in the container. The Docker-driven stack commands are host-only, and `bun run stack env --reset` must not run in the container, because it would write host-stack values into `.devcontainer/.env`.
- A one-shot `deps` service runs `bun install --frozen-lockfile` before the workspace container starts.
- Application services are started manually in the workspace, so changing them does not require rebuilding or restarting the devcontainer.
- The devcontainer seeds no embedding setting. After `/init`, set the embedding endpoint on the instance Settings page, for example an Ollama-compatible endpoint on the Docker host at `http://host.docker.internal:11434/v1`.
- OCR-backed asset preparation runs in the worker process and requires Tesseract plus the `eng` and `deu` language packs when you run workers outside Docker.
- OCR language defaults to `eng` on host setups. Set `KREUZBERG_OCR_LANGUAGE=eng+deu` only where both Tesseract packs are installed.
- Email delivery stays in log-only mode unless `SMTP_HOST` and `SMTP_FROM` are both configured.
- Log-only email mode writes complete messages, including authentication and invitation links, to application logs for local testing. Configure SMTP in production and treat log-only output as sensitive.
- `docker-compose.local.yaml` and `.devcontainer/docker-compose.dev.yaml` are development-only overrides and are not deployment manifests.

### Local Docker Compose app stack

If you want a runnable local stack outside the devcontainer, use:

```bash
docker compose -f docker-compose.yaml -f docker-compose.local.yaml up -d --build
```

This starts:
- the main app container on `localhost:3000`
- the docs/web container on `localhost:3001`
- a dedicated workers container for scheduled and background jobs
- PostgreSQL on `localhost:5432`
- SeaweedFS S3 API on `localhost:8333`
- Qdrant HTTP on `localhost:6333`
- Qdrant gRPC on `localhost:6334`
- SpiceDB gRPC on `localhost:50051`

Stop it with:

```bash
docker compose -f docker-compose.yaml -f docker-compose.local.yaml down
```

Notes:
- The local override injects development defaults for required application variables.
- Embeddings need an OpenAI-compatible endpoint, which an instance admin sets on the instance Settings page after `/init`. Chats and image descriptions use the providers an admin adds in the app.
- SeaweedFS creates the buckets on startup, and a one-shot service applies the SpiceDB schema once the database migrations have succeeded.

### Manual host setup

Use this only when you cannot run Docker. Provide PostgreSQL, Qdrant, SpiceDB, S3-compatible storage, and an OpenAI-compatible endpoint yourself, then:

```bash
cp .env.example .env
bun install --frozen-lockfile
```

Edit `.env`, then run:

```bash
bun run stack migrate
bun run stack dev
bun run stack workers
```

The stack subcommands only load `.env` and run the workspace scripts; they do not start containers unless you call `bun run stack up`.

Run `bun run build`, then `bun run stack exec -- bun run start` for the app and `bun run stack exec -- bun run workers:start` for the workers.

The e2e inference mock starts fresh and its worker-local scenarios reset before
and after each test. Playwright also runs the docs image on `WEB_PORT`, or
reuses a running `bun run stack web`, which the OrcAI Assistant reads through
`WEB_INTERNAL_URL` during `bun run stack e2e`. Admin browser pages use sessions separate from API clients.
Stack flags before `--` are validated; delegated flags belong after `--`.

## Configuration

Runtime configuration is loaded across app and package config modules. Every value comes from the container environment and applies on restart, so one image serves any deployment; build args only carry image identity.

- [apps/app/src/lib/effect/services/config.ts](apps/app/src/lib/effect/services/config.ts)
- [packages/ai/src/provider-key.ts](packages/ai/src/provider-key.ts)
- [packages/db/src/config.ts](packages/db/src/config.ts)
- [packages/notifications/src/config.ts](packages/notifications/src/config.ts)
- [packages/observability/src/config.ts](packages/observability/src/config.ts)
- [packages/qdrant/src/config.ts](packages/qdrant/src/config.ts)
- [packages/s3/src/server/config.ts](packages/s3/src/server/config.ts)
- [packages/spice-db/src/config.ts](packages/spice-db/src/config.ts)

### Core URL and auth variables

- `BETTER_AUTH_URL`: The app's public origin, used for auth callbacks and links in emails. Passkeys are bound to its host name, so changing the domain invalidates them.
- `WEB_URL`: Public docs site base URL used by the app dashboard and the Assistant's docs links (optional). The Assistant also reads the docs from it unless `WEB_INTERNAL_URL` is set; without it the Assistant cannot read the docs.
- `WEB_INTERNAL_URL`: Docs site origin the app server fetches for the Assistant (optional, defaults to `WEB_URL`; Docker Compose sets `http://web:3001`).
- `BETTER_AUTH_SECRET`: Better Auth signing secret.
- `BETTER_AUTH_RATE_LIMIT`: `false` turns off Better Auth's rate limiting (optional; on in production by default). It keys clients by `X-Forwarded-For`; requests without exactly one address in it share one limit, unless `BETTER_AUTH_TRUSTED_PROXIES` lists the proxies that added the others.
- `BETTER_AUTH_TRUSTED_PROXIES`: Comma-separated IP addresses or CIDR ranges of the reverse proxies in front of the app (optional, empty by default). Better Auth then reads `X-Forwarded-For` from the right, skips these addresses and takes the next one as the client's, for rate limiting and session IP addresses. List only the proxies' own addresses, not a private range clients also use.
- `ENCRYPTION_KEY`: 32 to 64 character application encryption key. Provider API keys are stored encrypted with it, so the app and the workers need the same value.
- `TWO_FACTOR_REQUIRED`: Who must use two-factor authentication: `none` (default), `admins` (instance admins) or `all` (optional). A covered user without it is sent to set it up before using the app.

### Required infrastructure variables

- `POSTGRES_USER`
- `POSTGRES_PASSWORD`
- `POSTGRES_HOST`
- `POSTGRES_PORT`
- `POSTGRES_DB`
- `S3_ENDPOINT`
- `S3_ACCESS_KEY`
- `S3_SECRET_KEY`
- `QDRANT_URL`
- `QDRANT_API_KEY`
- `SPICEDB_ENDPOINT`
- `SPICEDB_TOKEN`

PostgreSQL optional:

- `POSTGRES_POOL_MAX`: The most connections each pool opens, default `10`. The app runs three pools (queries, Better Auth, pg-boss) and the workers two (queries, pg-boss), so one app and one worker process open at most 50. Keep `POSTGRES_POOL_MAX × (3 × app processes + 2 × worker processes)` below `max_connections − 3 − other clients`: PostgreSQL accepts 100 connections by default and keeps 3 for superusers, and migrations, backups and admin sessions use some of the rest. Two app processes and one worker fit the defaults (80). For more, lower `POSTGRES_POOL_MAX` or raise `max_connections`. See [Self-hosting docs: Services](apps/web/content/docs/self-hosting/services.mdx#connections).

The query pools of the app and the workers turn off PostgreSQL's JIT compilation on their connections, because compiling the app's short queries takes longer than running them. The Better Auth and pg-boss pools keep the server's setting.

SpiceDB optional:

- `SPICEDB_SECURITY`: Transport mode for SpiceDB client. Valid values: `secure`, `insecure-localhost`, `insecure-plaintext` (default).
- `SPICEDB_READ_TIMEOUT`: How long a permission check may wait for SpiceDB before the request answers 503, default `5 seconds`.

### Embeddings

No environment variable sets the embedding endpoint. An instance admin saves the OpenAI-compatible base URL, API key, model and the optional query and passage prefixes some models expect on the instance Settings page (`/instance/settings`), and **Save and test** stores them only after a test embedding works and reads the dimensions from it. The setting lives in PostgreSQL with the key encrypted by `ENCRYPTION_KEY`. It is the same for every organisation on the instance, and chats use the providers an admin adds in the app.

Until embeddings are set up, uploads are prepared and wait for indexing, and repository search is unavailable. Each embedding model gets its own Qdrant collection, `orcai-chunks-g<generation>-<model>-<dimensions>`. After the first save, OrcAI creates it, embeds every repository asset again from its stored extraction, and deletes the `orcai-chunks-<dimensions>` collection of an instance that set its embedding model through environment variables. Changing the API key, base URL or query prefix applies at once. Changing the model or the passage prefix, after a confirmation, moves search to a new collection at once, deletes the old one and embeds every repository asset again, and the Settings page counts the progress per organisation, with Retry failed assets and Re-embed everything. See [Self-hosting docs: Configuration](apps/web/content/docs/self-hosting/configuration.mdx).

### Optional variables

- `KREUZBERG_OCR_LANGUAGE`: OCR languages for background asset preparation. Defaults to `eng`; use `eng+deu` only where both Tesseract packs are available.
- `WORKER_POLLING_INTERVAL_SECONDS`: Replaces how often every background worker polls its queue (pg-boss minimum 0.5). Unset, each worker keeps its own interval of 2 to 30 seconds; the e2e pipeline run uses 0.5.
- `S3_REGION`: Defaults to `eu-central-1`.
- `S3_PUBLIC_ENDPOINT`: Endpoint in the presigned URLs that browsers upload to and download from, so it must be reachable from browsers. Defaults to `S3_ENDPOINT`. The app's Content Security Policy allows its origin.
- `SMTP_*`: Optional. If you enable SMTP delivery, `SMTP_HOST` and `SMTP_FROM` must both be set. `SMTP_USERNAME` and `SMTP_PASSWORD` must either both be set or both be omitted. If `SMTP_SECURE` is unset, it is derived from port (`true` for 465, otherwise `false`).
- `UMAMI_SCRIPT_URL`, `UMAMI_WEBSITE_ID`: Optional Umami analytics. Both or neither; one alone logs a warning and keeps analytics off. With both set, the Content Security Policy allows the script's origin.
- `FEEDBACK_EMAIL`: Optional address the last card of the first tour names for feedback. Without a valid address the card says nothing about feedback.
- `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`: Optional OpenTelemetry export configuration. Traces, logs and metrics are exported once the endpoint is set.
- `OTEL_RESOURCE_ATTRIBUTES`: Optional resource attributes such as `deployment.environment=production`, attached to every exported signal of the app and the workers.

See [.env.example](.env.example) for a current baseline.

## Common Commands

- `bun run stack up`: start this checkout's infrastructure and apply migrations
- `bun run dev`: start the development server (alias for `bun run stack dev`)
- `bun run verify`: run lint and unit tests
- `bun run test:integration`: run the integration tier against the stack
- `bun run e2e`: reset the stack and run the end-to-end suite and the integration tier
- `bun run build`: build the app, documentation site, and workers
- `bun run build:app`: build only the main app
- `bun run build:web`: build only the documentation site
- `bun run build:workers`: bundle only the workers into `apps/workers/dist`
- `bun run start`: run the production server from `apps/app/.output`
- `bun run workers:dev`: start worker process directly on the host
- `bun run workers:start`: run the worker bundle from `apps/workers/dist`
- `bun run lint`: run Biome, the Effect-aware TypeScript check, the migration check, and Knip. Biome also fails a module in `apps/app/src/lib` that imports from `components`, `hooks` or `routes`, and any import cycle outside the Drizzle schema files
- `bun run ci`: run the same lint, test, docs type-check, and build suite used by GitHub Actions
- `bun run prompt-evals`: run the prompt evals against real models through OpenRouter, on demand for prompt changes (see `.agents/skills/prompting/EVALS.md`)
- `bun run stack exec -- bun run retrieval-evals`: run the retrieval evals against the stack's Qdrant and real models, on demand for extraction, indexing and search changes (see the contributing docs)
- `bun run stack migrate`: apply SQL migrations and the SpiceDB schema
- `bun run stack exec -- bun run --filter @orcai/db generate`: generate a new Drizzle migration
- `bun run --filter @orcai/db check`: fail when two migrations branch from the same parent and change the same entity; after a rebase onto `main`, regenerate the branch's migration
- `bun run stack exec -- bun run --filter @orcai/db studio`: open Drizzle Studio
- `bun run stack exec -- bun run --filter @orcai/spice-db status`: inspect SpiceDB schema migration status

## Contributing

Contributions to the main repository should follow this workflow:

1. Create a branch from the latest `main`.
2. Implement your change with focused scope.
3. Run local checks.
4. Commit with Conventional Commit format.
5. Open a pull request with validation notes.

Recommended validation before opening a PR:

```bash
bun run ci
```

Additional useful checks:

```bash
bun run test
bun run --filter @orcai/web types:check
```

Repository hooks and rules:

- `pre-commit` runs `lint-staged`, which applies Biome's safe fixes and formatting to the staged files and fails on remaining errors.
- `commit-msg` runs commitlint with `@commitlint/config-conventional`.
- `pre-push` runs `bun run prepush`, which is `bun run lint`.
- The TypeScript check runs `effect-tsgo tsc` from `@effect/tsgo`: TypeScript 7 with the Effect diagnostics in the same pass. Effect errors and warnings fail it, suggestions stay hidden. The options sit in the `@effect/language-service` plugin entry in `tsconfig.base.json`. `@effect/tsgo` ships compiler builds for specific TypeScript versions, so update `typescript` and `@effect/tsgo` together.
- In VS Code, the TypeScript 7 extension (`TypeScriptTeam.native-preview`, in the devcontainer list) uses the workspace compiler, which `.vscode/settings.json` selects. For Effect diagnostics in the editor, run `bunx effect-tsgo patch --typescript --no-oxlint` once after installing, and `bunx effect-tsgo unpatch --typescript --no-oxlint` to undo it. Other editors can start `bunx effect-tsgo tsc --lsp --stdio` as their language server without patching.

For contributor docs on branch naming, PR content, and documentation expectations, see [Development docs: Contributing To The Main Repo](apps/web/content/docs/development/contributing.mdx).

Security issues should be reported privately according to [SECURITY.md](SECURITY.md). General contribution guidance is also available in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

OrcAI is free software licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`). If you modify OrcAI and make the modified version available to users over a network, you must offer those users access to the corresponding source code under the same license.

## Architecture Summary

1. Instructors upload course material.
2. Background jobs prepare files and extract their text.
3. Assets are stored in S3-compatible buckets and indexed in Qdrant.
4. Students interact with the OrcAI chat interface.
5. Relevant course context is retrieved and sent to the configured model endpoint.
6. Responses and optional observability signals are returned through the app.

## Research Context

OrcAI remains part of the Sokratesᵗ research initiative at Rhine-Waal University and is currently restricted to invited participants.

Important constraints:
- This is still an experimental platform.
- Regular backups are not guaranteed during testing.
- Chat quality depends on the configured model endpoint and indexed course material.

## Contact

For collaboration or project questions, contact [sokratest@hochschule-rhein-waal.de](mailto:sokratest@hochschule-rhein-waal.de).

## Funding Notice

OrcAI continues the work of the Sokratesᵗ project at Rhine-Waal University.

Project links:
- [About Sokratesᵗ](https://www.hochschule-rhein-waal.de/de/fakultaeten/kommunikation-und-umwelt/forschungsprojekte/sokratest)
- [About KI:edu.nrw](https://ki-edu-nrw.ruhr-uni-bochum.de/ueber-das-projekt/phase-2/praxis-transferprojekte/aktuelle-praxisprojekte/#sokratest)

Supported by:
- KI:edu.nrw
- DH.nrw
- MKW NRW
