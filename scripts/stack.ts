/**
 * OrcAI development stack.
 *
 * One command per worktree that owns the backing services (PostgreSQL,
 * SeaweedFS, Qdrant, SpiceDB) in an isolated Docker Compose project, picks free
 * loopback ports, writes them to `.env`, applies migrations, and runs the app
 * with that environment.
 *
 * Usage: bun run stack <command> [options]
 *
 *   up [--reset]           Start infrastructure, write .env, run migrations.
 *   down [--volumes]       Stop infrastructure. --volumes also deletes data.
 *   status                 Show container state and probe every service.
 *   env [--reset]          Print the path and content of the resolved .env.
 *   migrate                Apply database migrations and the SpiceDB schema.
 *   reset                  Empty every store, then reapply migrations.
 *   build [-- <bake args>] Build the app, docs, and workers production images.
 *   e2e [--no-reset] [--no-build] [--no-integration] [--pipeline]
 *                          Install the pinned Chromium, build the images,
 *                          reset, run the Playwright suite against them,
 *                          then the integration tier. --no-build uses the
 *                          images already built. --pipeline runs only the
 *                          pipeline specs, with workers.
 *   dev [--all]            Run the app dev server. --all adds workers and web.
 *   workers                Run the background workers.
 *   web                    Run the docs site dev server.
 *   logs [service...]      Follow infrastructure logs.
 *   exec -- <cmd...>       Run any command with the stack environment.
 *
 * Everything after `--` reaches the subcommand unchanged, so
 * `bun run stack e2e -- --grep auth` and `bun run stack e2e -- --ui` forward
 * those arguments to Playwright.
 *
 * `reset` wipes the data of every store (PostgreSQL, SpiceDB relationships,
 * S3 objects, Qdrant collections) while leaving the containers
 * and `.env` in place; `e2e` does the same unless `--no-reset` is given. Both
 * refuse to run unless POSTGRES_HOST is a loopback address, the stack is named
 * `orcai-*`, and nothing is listening on the app port. There is no override.
 * `build` and `e2e` tag the images `<stack>-app`, `<stack>-web`, and
 * `<stack>-workers`, built by `docker buildx bake` from the Compose file;
 * `build` forwards its arguments to bake.
 * `e2e` runs the images on the host network with the stack environment.
 * `e2e --no-reset` reuses an app already listening on PORT, for example
 * `bun run stack dev`, and skips building its image. An e2e run also starts
 * a mock inference server on E2E_INFERENCE_PORT, which the setup project saves
 * as the embedding endpoint right after `/init`; `up` and `reset` seed a
 * placeholder endpoint for development instead.
 * Each e2e run writes the app's output to `apps/e2e/logs`, and when Playwright
 * fails also the PostgreSQL and SpiceDB logs.
 * After Playwright, `e2e` runs `bun run test:integration` against the same
 * stack, whatever Playwright's result; `--no-integration` skips it.
 * `e2e --pipeline` runs the specs in `apps/e2e/tests/pipeline` instead of the
 * rest of the suite, with the background workers polling every half second.
 *
 * `reset`, `e2e` without `--no-reset`, and `down --volumes` ask before they
 * destroy anything. `--yes` answers the question up front, and a caller
 * without a terminal has to pass it.
 *
 * Global options:
 *   --name <stack>         Compose project name. Defaults to orcai-<worktree>.
 *   --env-file <path>      Env file (or ORCAI_ENV_FILE). Defaults to <repo>/.env.
 *   --yes                  Skip the confirmation of a destructive command.
 *
 * Overrides shared by every worktree on this machine can live in
 * `~/.config/orcai/dev.env` (or the file named by ORCAI_DEV_ENV_FILE). They are
 * merged on top of the generated defaults whenever `.env` is (re)created.
 */

import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import * as Bun from "bun";

const repoRoot = path.resolve(import.meta.dirname, "..");
const infraServices = [
	"postgres",
	"seaweedfs",
	"qdrant",
	"spicedb-database",
	"spicedb-migrate",
	"spicedb",
];
const portKeys = [
	"PORT",
	"WEB_PORT",
	"POSTGRES_PORT",
	"S3_PORT",
	"QDRANT_HTTP_PORT",
	"QDRANT_GRPC_PORT",
	"SPICEDB_GRPC_PORT",
	"SPICEDB_HTTP_PORT",
	"SPICEDB_POSTGRES_PORT",
	"E2E_INFERENCE_PORT",
] as const;
type PortKey = (typeof portKeys)[number];
type Ports = Record<PortKey, number>;
type Env = Record<string, string>;

interface Options {
	command: string;
	args: string[];
	flags: Set<string>;
	stackName: string;
	envFile: string;
}

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

export function parseOptions(argv: string[]): Options {
	const args: string[] = [];
	const flags = new Set<string>();
	let stackName: string | undefined = process.env.ORCAI_STACK_NAME;
	let envFile: string | undefined = process.env.ORCAI_ENV_FILE;
	let passthrough = false;

	for (let index = 0; index < argv.length; index += 1) {
		const value = argv[index] ?? "";
		if (passthrough) {
			args.push(value);
			continue;
		}
		if (value === "--") {
			passthrough = true;
			continue;
		}
		if (value === "--name") {
			stackName = argv[++index];
			if (!stackName || stackName.startsWith("--"))
				throw new Error("--name requires a value");
			continue;
		}
		if (value === "--env-file") {
			envFile = argv[++index];
			if (!envFile || envFile.startsWith("--"))
				throw new Error("--env-file requires a value");
			continue;
		}
		if (value.startsWith("-")) {
			if (
				![
					"--help",
					"--all",
					"--no-build",
					"--no-integration",
					"--no-reset",
					"--pipeline",
					"--reset",
					"--volumes",
					"--yes",
				].includes(value)
			) {
				throw new Error(
					`Unknown flag '${value}'. Put delegated arguments after --.`,
				);
			}
			flags.add(value.slice(2));
			continue;
		}
		args.push(value);
	}

	const command = flags.has("help") ? "help" : (args.shift() ?? "help");
	return {
		command,
		args,
		flags,
		stackName: sanitizeStackName(
			stackName ?? `orcai-${path.basename(repoRoot)}`,
		),
		envFile: path.resolve(repoRoot, envFile ?? ".env"),
	};
}

function sanitizeStackName(value: string): string {
	const sanitized = value
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "");
	if (sanitized.length === 0) {
		throw new Error(`Cannot derive a Compose project name from '${value}'`);
	}
	return sanitized;
}

// ---------------------------------------------------------------------------
// Env file handling
// ---------------------------------------------------------------------------

export function parseEnv(content: string): Env {
	const env: Env = {};
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.length === 0 || line.startsWith("#")) continue;
		const separator = line.indexOf("=");
		if (separator === -1) continue;
		const key = line
			.slice(0, separator)
			.trim()
			.replace(/^export\s+/, "");
		let value = line.slice(separator + 1).trim();
		const quoted = /^(["']).*\1$/.exec(value);
		if (quoted) {
			value = value.slice(1, -1);
		} else {
			const comment = value.indexOf(" #");
			if (comment !== -1) value = value.slice(0, comment).trim();
		}
		env[key] = value;
	}
	return env;
}

export function serializeEnv(env: Env, header: string[]): string {
	const lines = header.map((line) => `# ${line}`);
	lines.push("");
	for (const [key, value] of Object.entries(env)) {
		const needsQuotes = /[\s#"'$]/.test(value) || value.length === 0;
		lines.push(`${key}=${needsQuotes ? JSON.stringify(value) : value}`);
	}
	lines.push("");
	return lines.join("\n");
}

function readEnvFile(file: string): Env | null {
	if (!existsSync(file)) return null;
	return parseEnv(readFileSync(file, "utf8"));
}

function userOverlayFile(): string {
	return (
		process.env.ORCAI_DEV_ENV_FILE ??
		path.join(
			process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"),
			"orcai",
			"dev.env",
		)
	);
}

/**
 * The browser's origin for the app. WebAuthn refuses an IP address as the
 * relying party, so passkeys need a host name; the servers still bind
 * 127.0.0.1, which a client for `localhost` falls back to.
 */
const appUrlFor = (port: string) => `http://localhost:${port}`;

function defaultEnv(stackName: string, ports: Ports): Env {
	const appUrl = appUrlFor(String(ports.PORT));
	const webUrl = `http://127.0.0.1:${String(ports.WEB_PORT)}`;
	const s3Url = `http://127.0.0.1:${String(ports.S3_PORT)}`;
	return {
		ORCAI_STACK_NAME: stackName,

		PORT: String(ports.PORT),
		WEB_PORT: String(ports.WEB_PORT),
		BETTER_AUTH_URL: appUrl,
		WEB_URL: webUrl,

		BETTER_AUTH_SECRET: randomSecret(48),
		ENCRYPTION_KEY: randomSecret(32),

		POSTGRES_USER: "postgres",
		POSTGRES_PASSWORD: "postgres",
		POSTGRES_HOST: "127.0.0.1",
		POSTGRES_PORT: String(ports.POSTGRES_PORT),
		POSTGRES_DB: "app",
		POSTGRES_SSL: "false",

		S3_PORT: String(ports.S3_PORT),
		S3_ENDPOINT: s3Url,
		S3_PUBLIC_ENDPOINT: s3Url,
		S3_REGION: "eu-central-1",
		S3_ACCESS_KEY: "s3admin",
		S3_SECRET_KEY: randomSecret(24),

		QDRANT_HTTP_PORT: String(ports.QDRANT_HTTP_PORT),
		QDRANT_GRPC_PORT: String(ports.QDRANT_GRPC_PORT),
		QDRANT_URL: `http://127.0.0.1:${String(ports.QDRANT_HTTP_PORT)}/`,
		QDRANT_API_KEY: "dev-qdrant-key",

		SPICEDB_GRPC_PORT: String(ports.SPICEDB_GRPC_PORT),
		SPICEDB_HTTP_PORT: String(ports.SPICEDB_HTTP_PORT),
		SPICEDB_POSTGRES_PORT: String(ports.SPICEDB_POSTGRES_PORT),
		SPICEDB_ENDPOINT: `127.0.0.1:${String(ports.SPICEDB_GRPC_PORT)}`,
		SPICEDB_TOKEN: "dev-spicedb-token",
		SPICEDB_GRPC_PRESHARED_KEY: "dev-spicedb-token",
		SPICEDB_SECURITY: "insecure-plaintext",
		SPICEDB_POSTGRES_USER: "postgres",
		SPICEDB_POSTGRES_PASSWORD: "postgres",

		// Workers on the host need Tesseract with matching language packs.
		KREUZBERG_OCR_LANGUAGE: "eng",

		// Loopback port of the mock inference server an e2e run starts; see
		// `e2eEnv`.
		E2E_INFERENCE_PORT: String(ports.E2E_INFERENCE_PORT),
	};
}

export function randomSecret(bytes: number): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString(
		"hex",
	);
}

async function createEnv(options: Options): Promise<Env> {
	const ports = await allocatePorts(options.stackName);
	const env = defaultEnv(options.stackName, ports);
	const overlayFile = userOverlayFile();
	const overlay = readEnvFile(overlayFile);
	if (overlay) {
		Object.assign(env, overlay);
		log(`Applied overrides from ${overlayFile}`);
	}
	mkdirSync(path.dirname(options.envFile), {
		recursive: true,
	});
	writeFileSync(
		options.envFile,
		serializeEnv(env, [
			`Generated by \`bun run stack up\` for Compose project '${options.stackName}'.`,
			"Edit freely; values persist until `bun run stack env --reset`.",
			`Machine-wide overrides: ${overlayFile}`,
		]),
	);
	log(`Wrote ${options.envFile}`);
	return env;
}

async function loadOrCreateEnv(options: Options, reset = false): Promise<Env> {
	if (!reset) {
		const existing = readEnvFile(options.envFile);
		if (existing) return existing;
	}
	return await createEnv(options);
}

function requireEnv(options: Options): Env {
	const env = readEnvFile(options.envFile);
	if (!env) {
		throw new Error(
			`${options.envFile} does not exist. Run \`bun run stack up\` first, or \`bun scripts/devcontainer-env.ts\` inside the devcontainer.`,
		);
	}
	return env;
}

// ---------------------------------------------------------------------------
// Port allocation
// ---------------------------------------------------------------------------

// Below Linux's ephemeral range (32768+), where a client's source port can
// hold a stack port and make the server fail to bind.
const portRangeStart = 20000;
const portRangeEnd = 32760;
const portBlockSize = 20;

async function allocatePorts(stackName: string): Promise<Ports> {
	// Derive a stable starting block from the stack name so a recreated .env
	// usually lands on the same ports, then probe forward until a whole block
	// is free.
	const blocks = Math.floor((portRangeEnd - portRangeStart) / portBlockSize);
	const startBlock = Bun.hash.xxHash32(stackName) % blocks;
	for (let offset = 0; offset < blocks; offset += 1) {
		const base =
			portRangeStart + ((startBlock + offset) % blocks) * portBlockSize;
		const candidates = portKeys.map((_, index) => base + index);
		const free = await Promise.all(candidates.map(isPortFree));
		if (free.every(Boolean)) {
			return Object.fromEntries(
				portKeys.map((key, index) => [
					key,
					candidates[index],
				]),
			) as Ports;
		}
	}
	throw new Error(
		`No free port block between ${String(portRangeStart)} and ${String(portRangeEnd)}`,
	);
}

function isPortFree(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = net.createServer();
		server.unref();
		server.once("error", () => resolve(false));
		server.listen(port, "127.0.0.1", () => {
			server.close((error) => resolve(!error));
		});
	});
}

// ---------------------------------------------------------------------------
// Docker Compose
// ---------------------------------------------------------------------------

function composeArgs(options: Options): string[] {
	return [
		"compose",
		"--project-name",
		options.stackName,
		"--file",
		path.join(repoRoot, "docker-compose.yaml"),
		"--file",
		path.join(repoRoot, "docker-compose.infra.yaml"),
	];
}

function withEnv(env: Env): Env {
	return {
		...(process.env as Env),
		...env,
	};
}

async function compose(
	options: Options,
	env: Env,
	args: string[],
	quiet = false,
): Promise<number> {
	const proc = Bun.spawn(
		[
			"docker",
			...composeArgs(options),
			...args,
		],
		{
			cwd: repoRoot,
			env: withEnv(env),
			stdin: "inherit",
			stdout: quiet ? "ignore" : "inherit",
			stderr: "inherit",
		},
	);
	return await proc.exited;
}

const oneShotServices = [
	"spicedb-migrate",
];
const longRunningServices = infraServices.filter(
	(service) => !oneShotServices.includes(service),
);

async function composeUp(options: Options, env: Env): Promise<void> {
	log(`Starting infrastructure for '${options.stackName}'`);
	// Start everything (Compose orders the one-shot bootstrap containers via
	// depends_on), then block until the long-running services report healthy.
	// `--wait` treats an exited one-shot container as a failure, so it only
	// covers the long-running set.
	const started = await compose(options, env, [
		"up",
		"--detach",
		"--quiet-pull",
		...infraServices,
	]);
	if (started !== 0) {
		throw new Error(
			`docker compose up exited with code ${String(started)}. If a port is taken, run \`bun run stack env --reset\` and retry.`,
		);
	}
	const healthy = await compose(options, env, [
		"up",
		"--detach",
		"--wait",
		"--no-deps",
		...longRunningServices,
	]);
	if (healthy !== 0) {
		throw new Error("Infrastructure did not become healthy in time");
	}
	await assertOneShotsSucceeded(options, env);
}

async function composeCapture(
	options: Options,
	env: Env,
	args: string[],
): Promise<string> {
	const proc = Bun.spawn(
		[
			"docker",
			...composeArgs(options),
			...args,
		],
		{
			cwd: repoRoot,
			env: withEnv(env),
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	const output = await new Response(proc.stdout).text();
	const code = await proc.exited;
	if (code !== 0) {
		throw new Error(
			`docker compose ${args[0] ?? ""} exited with code ${String(code)}`,
		);
	}
	return output;
}

async function assertOneShotsSucceeded(
	options: Options,
	env: Env,
): Promise<void> {
	const output = await composeCapture(options, env, [
		"ps",
		"--all",
		"--format",
		"json",
		...oneShotServices,
	]);
	for (const line of output.split("\n").filter((entry) => entry.trim())) {
		const container = JSON.parse(line) as {
			Service: string;
			State: string;
			ExitCode: number;
		};
		if (container.State === "exited" && container.ExitCode !== 0) {
			throw new Error(
				`Bootstrap service '${container.Service}' exited with code ${String(container.ExitCode)}. Inspect it with \`bun run stack logs ${container.Service}\`.`,
			);
		}
	}
}

// ---------------------------------------------------------------------------
// Running workspace commands with the stack environment
// ---------------------------------------------------------------------------

async function run(
	command: string[],
	env: Env,
	cwd = repoRoot,
): Promise<number> {
	const proc = Bun.spawn(command, {
		cwd,
		env: withEnv(env),
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	forwardSignals(proc);
	return await proc.exited;
}

let interrupted = false;

function forwardSignals(proc: Bun.Subprocess): void {
	for (const signal of [
		"SIGINT",
		"SIGTERM",
	] as const) {
		process.on(signal, () => {
			interrupted = true;
			proc.kill(signal);
		});
	}
}

async function runOrThrow(
	label: string,
	command: string[],
	env: Env,
): Promise<void> {
	log(label);
	const code = await run(command, env);
	if (code !== 0) {
		throw new Error(`${label} failed with exit code ${String(code)}`);
	}
}

/** A dev stack embeds with a placeholder endpoint until an admin saves another on the Settings page. */
async function seedDevEmbeddings(env: Env): Promise<void> {
	await runOrThrow(
		"Seeding the dev embedding setting",
		[
			"bun",
			"run",
			"--filter",
			"@orcai/qdrant",
			"seed:dev",
		],
		env,
	);
}

async function migrate(env: Env): Promise<void> {
	await runOrThrow(
		"Applying database migrations",
		[
			"bun",
			"run",
			"--filter",
			"@orcai/db",
			"migrate",
		],
		env,
	);
	await runOrThrow(
		"Applying SpiceDB schema",
		[
			"bun",
			"run",
			"--filter",
			"@orcai/spice-db",
			"up",
		],
		env,
	);
}

/**
 * When Paseo starts a service script it hands over the port it proxies and the
 * public URL of that proxy. Prefer those so the browser and Better Auth agree
 * on one origin.
 */
function appEnv(env: Env): Env {
	const paseoPort = process.env.PASEO_PORT;
	const paseoUrl = process.env.PASEO_URL;
	const webUrl = process.env.PASEO_SERVICE_WEB_URL;
	const result: Env = {
		...env,
	};
	if (paseoPort) result.PORT = paseoPort;
	if (paseoUrl) result.BETTER_AUTH_URL = paseoUrl;
	if (webUrl) result.WEB_URL = webUrl;
	return result;
}

function webEnv(env: Env): Env {
	return {
		...env,
		PORT: process.env.PASEO_PORT ?? env.WEB_PORT ?? "3001",
	};
}

function workspaceScript(filter: string, script: string): string[] {
	return [
		"bun",
		"run",
		"--filter",
		filter,
		script,
	];
}

async function runDev(options: Options, env: Env): Promise<number> {
	if (!options.flags.has("all")) {
		return await run(workspaceScript("@orcai/app", "dev"), appEnv(env));
	}
	const children = [
		Bun.spawn(workspaceScript("@orcai/app", "dev"), {
			cwd: repoRoot,
			env: withEnv(appEnv(env)),
			stdout: "inherit",
			stderr: "inherit",
		}),
		Bun.spawn(workspaceScript("@orcai/workers", "dev"), {
			cwd: repoRoot,
			env: withEnv(env),
			stdout: "inherit",
			stderr: "inherit",
		}),
		Bun.spawn(workspaceScript("@orcai/web", "dev"), {
			cwd: repoRoot,
			env: withEnv(webEnv(env)),
			stdout: "inherit",
			stderr: "inherit",
		}),
	];
	const stopAll = () => {
		for (const child of children) child.kill();
	};
	process.on("SIGINT", stopAll);
	process.on("SIGTERM", stopAll);
	const codes = await Promise.all(children.map((child) => child.exited));
	return codes.find((code) => code !== 0) ?? 0;
}

// ---------------------------------------------------------------------------
// Data reset
// ---------------------------------------------------------------------------

const loopbackHosts = new Set([
	"127.0.0.1",
	"localhost",
	"::1",
]);

/**
 * A reset destroys data, so it only ever runs against a stack this script owns
 * on this machine. There is no override.
 */
async function assertResettable(options: Options, env: Env): Promise<void> {
	const host = env.POSTGRES_HOST ?? "";
	if (!loopbackHosts.has(host)) {
		throw new Error(
			`Refusing to reset '${options.stackName}': POSTGRES_HOST is '${host}', not a loopback address.`,
		);
	}
	const s3 = URL.parse(env.S3_ENDPOINT ?? "");
	if (
		!s3 ||
		!env.S3_PORT ||
		!loopbackHosts.has(s3.hostname) ||
		s3.port !== env.S3_PORT
	) {
		throw new Error(
			`Refusing to reset '${options.stackName}': S3_ENDPOINT is '${env.S3_ENDPOINT ?? ""}', not this stack's SeaweedFS on loopback port ${env.S3_PORT ?? ""}.`,
		);
	}
	if (!options.stackName.startsWith("orcai-")) {
		throw new Error(
			`Refusing to reset: stack '${options.stackName}' is not named 'orcai-*'.`,
		);
	}
	// A running app keeps state in memory (the bootstrap status, the pg-boss
	// schema it created on start) that a reset would silently invalidate.
	if (await isAppListening(env)) {
		throw new Error(
			`Refusing to reset: an app is listening on ${env.BETTER_AUTH_URL ?? ""}. Stop it first, or run \`bun run stack e2e --no-reset\` to test against it.`,
		);
	}
}

const affirmatives = new Set([
	"y",
	"yes",
]);

/**
 * Ask before destroying data. `--yes` skips the question, which every
 * non-interactive caller has to pass; without a terminal there is nobody to
 * answer, so the command refuses rather than assuming consent.
 */
function confirmDestructive(options: Options, warning: string): void {
	if (options.flags.has("yes")) return;
	if (!process.stdin.isTTY) {
		throw new Error(`${warning} Pass --yes to confirm non-interactively.`);
	}
	const answer = prompt(`${warning} Continue? [y/N]`);
	if (!affirmatives.has((answer ?? "").trim().toLowerCase())) {
		throw new Error("Aborted.");
	}
}

/**
 * Whether anything accepts a TCP connection on the app port.
 *
 * A dev server that is still compiling answers the socket long before it
 * answers a request, so the connect alone decides. An HTTP probe would time
 * out against a cold server and let the reset drop the database under it.
 */
async function isAppListening(env: Env): Promise<boolean> {
	return await tcpProbe("127.0.0.1", envValue(env, "PORT"))();
}

function envValue(env: Env, key: string): string {
	const value = env[key];
	if (!value) {
		throw new Error(`${key} is missing from the env file`);
	}
	return value;
}

async function resetPostgres(env: Env): Promise<void> {
	const database = envValue(env, "POSTGRES_DB");
	if (!/^[a-z0-9_]+$/i.test(database)) {
		throw new Error(`POSTGRES_DB '${database}' is not a plain identifier`);
	}
	const admin = new Bun.SQL({
		hostname: envValue(env, "POSTGRES_HOST"),
		port: Number(envValue(env, "POSTGRES_PORT")),
		username: envValue(env, "POSTGRES_USER"),
		password: envValue(env, "POSTGRES_PASSWORD"),
		database: "postgres",
		max: 1,
	});
	try {
		// A dev server or worker holding sessions open would block DROP DATABASE.
		await admin`select pg_terminate_backend(pid)
			from pg_stat_activity
			where datname = ${database} and pid <> pg_backend_pid()`;
		await admin.unsafe(`drop database if exists "${database}"`);
		await admin.unsafe(`create database "${database}"`);
	} finally {
		await admin.end();
	}
	log(`Recreated PostgreSQL database '${database}'`);
}

async function resetSpiceDb(env: Env): Promise<void> {
	await runOrThrow(
		"Deleting SpiceDB relationships",
		[
			...workspaceScript("@orcai/spice-db", "reset"),
			"--yes",
		],
		env,
	);
}

/** The buckets SeaweedFS creates on startup, see `S3_BUCKET` in docker-compose.yaml. */
const s3Buckets = [
	"uploads",
	"processed-files",
];

async function resetObjectStorage(env: Env): Promise<void> {
	let deleted = 0;
	for (const bucket of s3Buckets) {
		const client = new Bun.S3Client({
			endpoint: envValue(env, "S3_ENDPOINT"),
			region: envValue(env, "S3_REGION"),
			accessKeyId: envValue(env, "S3_ACCESS_KEY"),
			secretAccessKey: envValue(env, "S3_SECRET_KEY"),
			bucket,
		});
		let startAfter: string | undefined;
		for (;;) {
			const page = await client.list({
				startAfter,
			});
			const keys = (page.contents ?? []).map((object) => object.key);
			await Promise.all(keys.map((key) => client.delete(key)));
			deleted += keys.length;
			if (!page.isTruncated || keys.length === 0) break;
			startAfter = keys.at(-1);
		}
	}
	log(
		`Deleted ${String(deleted)} objects from ${String(s3Buckets.length)} buckets`,
	);
}

async function resetQdrant(env: Env): Promise<void> {
	const base = envValue(env, "QDRANT_URL").replace(/\/$/, "");
	const headers = {
		"api-key": envValue(env, "QDRANT_API_KEY"),
	};
	const listed = await fetch(`${base}/collections`, {
		headers,
	});
	if (!listed.ok) {
		throw new Error(
			`Qdrant answered ${String(listed.status)} when listing collections`,
		);
	}
	const body = (await listed.json()) as {
		result: {
			collections: {
				name: string;
			}[];
		};
	};
	for (const collection of body.result.collections) {
		const deleted = await fetch(
			`${base}/collections/${encodeURIComponent(collection.name)}`,
			{
				method: "DELETE",
				headers,
			},
		);
		if (!deleted.ok) {
			throw new Error(
				`Qdrant answered ${String(deleted.status)} when deleting collection '${collection.name}'`,
			);
		}
	}
	log(`Deleted ${String(body.result.collections.length)} Qdrant collections`);
}

/**
 * Empty every store of a stack while leaving its containers and env file in
 * place, so that the next run starts from an uninitialised instance.
 */
async function reset(options: Options, env: Env): Promise<void> {
	await assertResettable(options, env);
	confirmDestructive(
		options,
		`Resetting '${options.stackName}' deletes its database, authorisation, object storage, vector, and cache data.`,
	);
	log(`Resetting the data of '${options.stackName}'`);
	await resetPostgres(env);
	await migrate(env);
	await resetSpiceDb(env);
	await resetObjectStorage(env);
	await resetQdrant(env);
}

/**
 * The e2e suite runs a mock OpenAI-compatible server
 * (`apps/e2e/fixtures/inference/serve.ts`) on `E2E_INFERENCE_PORT`; its setup
 * project saves the mock as the instance's embedding endpoint right after
 * `/init`, so embeddings never reach a real provider. The assistant reads the docs site that
 * Playwright runs on `WEB_PORT` through `WEB_INTERNAL_URL`. Env files written
 * before the port existed get the slot the allocator would have chosen. With
 * `--no-reset` and an app already listening, that app keeps the endpoints it
 * was started with. A pipeline run sets `E2E_PIPELINE`, on which the
 * Playwright config selects the pipeline specs and starts the workers.
 */
function e2eEnv(env: Env, pipeline: boolean): Env {
	const inferencePort =
		env.E2E_INFERENCE_PORT ??
		String(
			Number(envValue(env, "PORT")) + portKeys.indexOf("E2E_INFERENCE_PORT"),
		);
	return {
		...env,
		// Also for a stack whose `.env` predates the host name.
		BETTER_AUTH_URL: appUrlFor(envValue(env, "PORT")),
		E2E_INFERENCE_PORT: inferencePort,
		WEB_INTERNAL_URL: `http://127.0.0.1:${envValue(env, "WEB_PORT")}`,
		// Every request comes from loopback without a forwarded client IP, so
		// the production limiter would put the whole suite in one bucket.
		BETTER_AUTH_RATE_LIMIT: "false",
		...(pipeline
			? {
					E2E_PIPELINE: "1",
					WORKER_POLLING_INTERVAL_SECONDS: "0.5",
				}
			: {}),
	};
}

const imageServices = [
	"app",
	"web",
	"workers",
] as const;
type ImageService = (typeof imageServices)[number];

function imageName(options: Options, service: ImageService): string {
	return `${options.stackName}-${service}`;
}

/**
 * Bake reads each service's Dockerfile and target from the Compose file, so
 * the images match a Compose deployment.
 */
async function buildImages(
	options: Options,
	env: Env,
	services: readonly ImageService[],
	bakeArgs: string[] = [],
): Promise<void> {
	await runOrThrow(
		`Building the ${services.join(", ")} images`,
		[
			"docker",
			"buildx",
			"bake",
			"--file",
			path.join(repoRoot, "docker-compose.yaml"),
			"--load",
			...services.flatMap((service) => [
				"--set",
				`${service}.tags=${imageName(options, service)}`,
			]),
			...bakeArgs,
			...services,
		],
		env,
	);
}

async function imageExists(image: string): Promise<boolean> {
	const proc = Bun.spawn(
		[
			"docker",
			"image",
			"inspect",
			image,
		],
		{
			stdout: "ignore",
			stderr: "ignore",
		},
	);
	return (await proc.exited) === 0;
}

// The Playwright config names each container after its image.
async function removeContainers(names: string[]): Promise<void> {
	await Bun.spawn(
		[
			"docker",
			"rm",
			"--force",
			...names,
		],
		{
			stdout: "ignore",
			stderr: "ignore",
		},
	).exited;
}

/**
 * Both streams of a container Playwright ran without `--rm`, once it has
 * stopped, so an abrupt end of Playwright still keeps its shutdown. Best
 * effort: a failure is reported and the run goes on.
 */
async function saveContainerLog(
	container: string,
	name: string,
): Promise<void> {
	try {
		await Bun.spawn(
			[
				"docker",
				"stop",
				container,
			],
			{
				stdout: "ignore",
				stderr: "ignore",
			},
		).exited;
		const file = openSync(path.join(e2eLogDir, `${name}.log`), "w");
		try {
			const exitCode = await Bun.spawn(
				[
					"docker",
					"logs",
					"--timestamps",
					container,
				],
				{
					stdout: file,
					stderr: file,
				},
			).exited;
			// Docker's own message is in the file.
			if (exitCode !== 0)
				throw new Error(`docker logs exited with code ${String(exitCode)}`);
		} finally {
			closeSync(file);
		}
	} catch (error) {
		log(`Could not save the ${name} log: ${String(error)}`);
	}
}

async function runE2e(options: Options, env: Env): Promise<number> {
	const pipeline = options.flags.has("pipeline");
	// No-op once this Playwright version's browser is in the shared cache.
	log("Installing the pinned Playwright Chromium");
	const installed = await run(
		[
			"bunx",
			"--no-install",
			"playwright",
			"install",
			"chromium",
		],
		env,
		path.join(repoRoot, "apps", "e2e"),
	);
	if (installed !== 0) {
		throw new Error(
			`Installing the pinned Playwright Chromium failed with exit code ${String(installed)}`,
		);
	}
	const images = Object.fromEntries(
		imageServices.map((service) => [
			service,
			imageName(options, service),
		]),
	) as Record<ImageService, string>;
	const containers = Object.values(images);
	await removeContainers(containers);
	// Playwright reuses a server already listening, such as `bun run stack dev`
	// or `bun run stack web`, so its image is not needed.
	const listening: Record<ImageService, () => Promise<boolean>> = {
		app: () => isAppListening(env),
		web: tcpProbe("127.0.0.1", envValue(env, "WEB_PORT")),
		workers: async () => false,
	};
	const origin = appUrlFor(envValue(env, "PORT"));
	if (env.BETTER_AUTH_URL !== origin && (await listening.app()))
		throw new Error(
			`The app listening on the stack port serves ${String(env.BETTER_AUTH_URL)}, but e2e opens ${origin}, which passkeys need. Set BETTER_AUTH_URL=${origin} in .env and restart it.`,
		);
	const needed: ImageService[] = [];
	for (const service of pipeline
		? ([
				"app",
				"workers",
			] as const)
		: ([
				"app",
				"web",
			] as const)) {
		if (!(await listening[service]())) needed.push(service);
	}
	if (options.flags.has("no-build")) {
		for (const service of needed) {
			if (!(await imageExists(images[service]))) {
				throw new Error(
					`Image ${images[service]} does not exist. Run \`bun run stack build\` or drop --no-build.`,
				);
			}
		}
	} else if (needed.length > 0) {
		await buildImages(options, env, needed);
	}
	if (!options.flags.has("no-reset")) {
		await reset(options, env);
	}
	// The fixtures and the integration tier import the generated messages.
	await runOrThrow(
		"Compiling messages",
		[
			"bun",
			"run",
			"--filter",
			"*",
			"paraglide:compile",
		],
		env,
	);
	const testEnv = e2eEnv(env, pipeline);
	const containerEnvDir = mkdtempSync(
		path.join(tmpdir(), `${options.stackName}-e2e-`),
	);
	const containerEnvFile = path.join(containerEnvDir, "env");
	rmSync(e2eLogDir, {
		recursive: true,
		force: true,
	});
	mkdirSync(e2eLogDir, {
		recursive: true,
	});
	let playwright: number;
	try {
		writeFileSync(
			containerEnvFile,
			Object.entries(testEnv)
				.map(([key, value]) => `${key}=${value}\n`)
				.join(""),
			{
				mode: 0o600,
			},
		);
		log(
			[
				"Running Playwright",
				...options.args,
			].join(" "),
		);
		playwright = await run(
			[
				"bunx",
				"--no-install",
				"playwright",
				"test",
				...options.args,
			],
			{
				...testEnv,
				E2E_CONTAINER_ENV_FILE: containerEnvFile,
				E2E_LOG_DIR: e2eLogDir,
				E2E_APP_IMAGE: images.app,
				E2E_WEB_IMAGE: images.web,
				E2E_WORKERS_IMAGE: images.workers,
			},
			path.join(repoRoot, "apps", "e2e"),
		);
	} finally {
		try {
			if (pipeline) await saveContainerLog(images.workers, "workers");
		} finally {
			await removeContainers(containers);
			rmSync(containerEnvDir, {
				recursive: true,
				force: true,
			});
		}
	}
	if (playwright !== 0 && !interrupted) await saveStackLogs(options, env);
	if (interrupted || options.flags.has("no-integration")) return playwright;
	// After Playwright: its setup project initializes the reset instance, which
	// the integration tier requires.
	log("Running the integration tier");
	const integration = await run(
		[
			"bun",
			"run",
			"test:integration",
		],
		{
			...env,
			ORCAI_ENV_FILE: options.envFile,
			ORCAI_STACK_NAME: options.stackName,
		},
	);
	return playwright !== 0 ? playwright : integration;
}

const e2eLogDir = path.join(repoRoot, "apps", "e2e", "logs");

/** The databases' side of a failed run, next to the app's output. */
async function saveStackLogs(options: Options, env: Env): Promise<void> {
	for (const service of [
		"postgres",
		"spicedb",
		"spicedb-database",
	]) {
		const proc = Bun.spawn(
			[
				"docker",
				...composeArgs(options),
				"logs",
				"--no-color",
				"--timestamps",
				service,
			],
			{
				cwd: repoRoot,
				env: withEnv(env),
				stdout: Bun.file(path.join(e2eLogDir, `${service}.log`)),
				stderr: "inherit",
			},
		);
		await proc.exited;
	}
	log(`Saved the logs of the run to ${e2eLogDir}`);
}

// ---------------------------------------------------------------------------
// Status probes
// ---------------------------------------------------------------------------

interface Probe {
	name: string;
	check: () => Promise<boolean>;
	detail: string;
}

/**
 * A probe that resolves true when the host accepts a TCP connection on the
 * port. Connecting is all it takes, so a server that is up but still busy
 * still counts as listening.
 */
function tcpProbe(host: string, port: string): () => Promise<boolean> {
	return () =>
		new Promise<boolean>((resolve) => {
			const socket = net.connect({
				host,
				port: Number(port),
			});
			socket.setTimeout(2000);
			socket.once("connect", () => {
				socket.destroy();
				resolve(true);
			});
			socket.once("error", () => resolve(false));
			socket.once("timeout", () => {
				socket.destroy();
				resolve(false);
			});
		});
}

function probes(env: Env): Probe[] {
	const http =
		(url: string, headers: Record<string, string> = {}) =>
		async () => {
			try {
				const response = await fetch(url, {
					headers,
					signal: AbortSignal.timeout(2000),
				});
				return response.ok;
			} catch {
				return false;
			}
		};
	return [
		{
			name: "postgres",
			check: tcpProbe(
				env.POSTGRES_HOST ?? "127.0.0.1",
				env.POSTGRES_PORT ?? "",
			),
			detail: `${env.POSTGRES_HOST ?? ""}:${env.POSTGRES_PORT ?? ""}/${env.POSTGRES_DB ?? ""}`,
		},
		{
			name: "seaweedfs",
			check: http(`${env.S3_ENDPOINT ?? ""}/healthz`),
			detail: env.S3_ENDPOINT ?? "",
		},
		{
			name: "qdrant",
			check: http(`${env.QDRANT_URL ?? ""}healthz`, {
				"api-key": env.QDRANT_API_KEY ?? "",
			}),
			detail: env.QDRANT_URL ?? "",
		},
		{
			name: "spicedb",
			check: tcpProbe("127.0.0.1", env.SPICEDB_GRPC_PORT ?? ""),
			detail: env.SPICEDB_ENDPOINT ?? "",
		},
		{
			name: "app",
			check: http(env.BETTER_AUTH_URL ?? ""),
			detail: `${env.BETTER_AUTH_URL ?? ""} (only while \`bun run stack dev\` runs)`,
		},
	];
}

async function status(options: Options, env: Env): Promise<number> {
	await compose(options, env, [
		"ps",
		"--all",
	]);
	console.log("");
	let failures = 0;
	for (const probe of probes(env)) {
		const ok = await probe.check();
		if (!ok && probe.name !== "app") failures += 1;
		console.log(
			`${ok ? "  up  " : " down "} ${probe.name.padEnd(9)} ${probe.detail}`,
		);
	}
	return failures === 0 ? 0 : 1;
}

function printSummary(options: Options, env: Env): void {
	console.log("");
	console.log(`Stack '${options.stackName}' is ready.`);
	console.log(`  env file       ${options.envFile}`);
	console.log(
		`  app            ${env.BETTER_AUTH_URL ?? ""}  (bun run stack dev)`,
	);
	console.log(`  docs           ${env.WEB_URL ?? ""}  (bun run stack web)`);
	console.log(
		`  postgres       ${env.POSTGRES_HOST ?? ""}:${env.POSTGRES_PORT ?? ""}`,
	);
	console.log(`  s3             ${env.S3_ENDPOINT ?? ""}`);
	console.log(`  qdrant         ${env.QDRANT_URL ?? ""}`);
	console.log(`  spicedb        ${env.SPICEDB_ENDPOINT ?? ""}`);
	console.log("");
}

function log(message: string): void {
	console.log(`[stack] ${message}`);
}

function printHelp(): void {
	const source = readFileSync(import.meta.path, "utf8");
	const doc = /\/\*\*([\s\S]*?)\*\//.exec(source)?.[1] ?? "";
	console.log(
		doc
			.split("\n")
			.map((line) => line.replace(/^\s*\* ?/, ""))
			.join("\n")
			.trim(),
	);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
	const options = parseOptions(process.argv.slice(2));

	switch (options.command) {
		case "up": {
			const env = await loadOrCreateEnv(options, options.flags.has("reset"));
			await composeUp(options, env);
			await migrate(env);
			await seedDevEmbeddings(env);
			printSummary(options, env);
			return 0;
		}
		case "down": {
			const env = readEnvFile(options.envFile) ?? {};
			const args = [
				"down",
				"--remove-orphans",
			];
			if (options.flags.has("volumes")) {
				confirmDestructive(
					options,
					`Removing the volumes of '${options.stackName}' deletes its stored data.`,
				);
				args.push("--volumes");
			}
			// Compose still interpolates the override file on `down`; feed
			// placeholders when the env file is already gone.
			const placeholders = Object.fromEntries(
				portKeys.map((key) => [
					key,
					env[key] ?? "0",
				]),
			);
			return await compose(
				options,
				{
					QDRANT_API_KEY: "unused",
					...placeholders,
					...env,
				},
				args,
			);
		}
		case "status":
			return await status(options, requireEnv(options));
		case "env": {
			const env = await loadOrCreateEnv(options, options.flags.has("reset"));
			console.log(`# ${options.envFile}`);
			console.log(serializeEnv(env, []).trim());
			return 0;
		}
		case "migrate":
			await migrate(requireEnv(options));
			return 0;
		case "reset": {
			const env = requireEnv(options);
			await reset(options, env);
			await seedDevEmbeddings(env);
			return 0;
		}
		case "build":
			await buildImages(
				options,
				requireEnv(options),
				imageServices,
				options.args,
			);
			return 0;
		case "e2e":
			return await runE2e(options, requireEnv(options));
		case "dev":
			return await runDev(options, requireEnv(options));
		case "workers":
			return await run(
				workspaceScript("@orcai/workers", "dev"),
				requireEnv(options),
			);
		case "web":
			return await run(
				workspaceScript("@orcai/web", "dev"),
				webEnv(requireEnv(options)),
			);
		case "logs":
			return await compose(options, requireEnv(options), [
				"logs",
				"--follow",
				...options.args,
			]);
		case "exec": {
			if (options.args.length === 0) {
				throw new Error("Usage: bun run stack exec -- <command...>");
			}
			return await run(options.args, requireEnv(options));
		}
		case "help":
			printHelp();
			return 0;
		default:
			printHelp();
			throw new Error(`Unknown command '${options.command}'`);
	}
}

if (import.meta.main) {
	try {
		process.exit(await main());
	} catch (error) {
		console.error(
			`[stack] ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exit(1);
	}
}
