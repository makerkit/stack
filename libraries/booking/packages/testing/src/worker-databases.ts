import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import pg from "pg";

/** Environment variable holding the server URL for integration tests. */
export const TEST_DATABASE_URL_ENV = "STACK_TEST_DATABASE_URL";
/** Vitest `provide` key carrying the template database URL. */
export const TEMPLATE_DATABASE_URL_KEY = "bookingTemplateDatabaseUrl";
/** Vitest `provide` key carrying the template database name. */
export const TEMPLATE_DATABASE_NAME_KEY = "bookingTemplateDatabase";

const PREFIX = "booking_test_";
const SAFE = /^[a-z0-9_]+$/;
const MAX_IDENTIFIER_BYTES = 63;

const HINT = `Start the local database with \`docker compose up -d\` and copy .env.example to .env (or export ${TEST_DATABASE_URL_ENV}).`;

/** Reads ONLY STACK_TEST_DATABASE_URL; DATABASE_URL is deliberately ignored. */
export function readTestDatabaseUrl(env: Record<string, string | undefined>): string {
  const value = env[TEST_DATABASE_URL_ENV];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${TEST_DATABASE_URL_ENV} is not set. ${HINT}`);
  }
  return value.trim();
}

/** Builds `booking_test_<runId>_<pkg>[_<worker>]` and validates every component. */
export function testDatabaseName(parts: {
  runId: string;
  pkg: string;
  worker?: string | number;
}): string {
  const components: [string, string][] = [
    ["runId", parts.runId],
    ["pkg", parts.pkg],
  ];
  if (parts.worker !== undefined) {
    components.push(["worker", String(parts.worker)]);
  }

  for (const [label, value] of components) {
    if (!SAFE.test(value)) {
      throw new Error(
        `Invalid ${label} "${value}" for a test database name: must match ^[a-z0-9_]+$.`,
      );
    }
  }

  const name = `${PREFIX}${components.map(([, value]) => value).join("_")}`;
  assertTestDatabaseName(name);
  return name;
}

/** Every CREATE/DROP DATABASE must pass through this guard. */
export function assertTestDatabaseName(name: string): void {
  if (!name.startsWith(PREFIX) || !SAFE.test(name)) {
    throw new Error(
      `Refusing to touch database "${name}": test databases must start with "${PREFIX}" and match ^[a-z0-9_]+$.`,
    );
  }

  if (Buffer.byteLength(name) > MAX_IDENTIFIER_BYTES) {
    throw new Error(
      `Test database name "${name}" exceeds PostgreSQL's ${MAX_IDENTIFIER_BYTES}-byte identifier limit.`,
    );
  }
}

/** Quotes a PostgreSQL identifier. */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function parseTestDatabaseUrl(url: string): URL {
  try {
    return new URL(url);
  } catch {
    // URL's TypeError carries the credential-bearing input as an enumerable property.
    throw new Error(`Invalid ${TEST_DATABASE_URL_ENV}.`);
  }
}

/** Returns `host:port/database` of a URL, never the credentials. */
export function describeTarget(url: string): string {
  const parsed = parseTestDatabaseUrl(url);
  return `${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname || "/"}`;
}

/** Returns the URL with the database swapped, keeping credentials. */
export function withDatabase(url: string, database: string): string {
  const parsed = parseTestDatabaseUrl(url);
  parsed.pathname = `/${encodeURIComponent(database)}`;
  return parsed.toString();
}

/** Builds the error for an unreachable server. Contains host:port/database, never the password. */
export function connectionErrorMessage(url: string, cause: unknown): string {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? ` (${String((cause as { code: unknown }).code)})`
      : "";
  return `Could not connect to PostgreSQL at ${describeTarget(url)}${code}. ${HINT}`;
}

/** Connects, runs `fn`, and always closes the connection. Errors name the target, not the password. */
export async function withClient<T>(
  url: string,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T> {
  parseTestDatabaseUrl(url);

  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => {});
    throw new Error(connectionErrorMessage(url, error));
  }

  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export interface IntegrationSetupOptions {
  /** Package label used in database names. Defaults to the sanitized cwd package directory name. */
  pkg?: string;
}

interface ProjectLike {
  provide(key: never, value: never): void;
}

function sanitize(value: string): string {
  const sanitized = value
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "_")
    .replaceAll(/^_+|_+$/g, "");
  return sanitized === "" ? "pkg" : sanitized;
}

/** Every DROP DATABASE in this module goes through here, so the guard always runs first. */
async function dropTestDatabase(client: pg.Client, name: string): Promise<void> {
  assertTestDatabaseName(name);
  await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
}

function newRunId(): string {
  return `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
}

/**
 * Creates the template database (with btree_gist) and returns a function that drops it.
 * Per-worker clones are created lazily by `getWorkerDatabaseUrl`.
 */
export async function createTemplateDatabase(
  serverUrl: string,
  options: IntegrationSetupOptions = {},
): Promise<{ name: string; url: string; drop: () => Promise<void> }> {
  const pkg = sanitize(options.pkg ?? basename(process.cwd()));
  const name = testDatabaseName({ runId: newRunId(), pkg });
  assertTestDatabaseName(name);
  const url = withDatabase(serverUrl, name);

  const drop = () => withClient(serverUrl, (client) => dropTestDatabase(client, name));

  await withClient(serverUrl, (client) => client.query(`CREATE DATABASE ${quoteIdent(name)}`));

  // Don't leave a half-built template behind if the extension cannot be installed.
  try {
    await withClient(url, (client) => client.query("CREATE EXTENSION IF NOT EXISTS btree_gist"));
  } catch (error) {
    await drop().catch(() => {});
    throw error;
  }

  return { name, url, drop };
}

/** SQL pattern matching every test database (`_` escaped, so it is a literal underscore). */
export const TEST_DATABASE_LIKE_PATTERN = "booking\\_test\\_%";

/** Pure equivalent of `LIKE 'booking\_test\_%' ESCAPE '\'`, for unit-testable filtering. */
export function matchesTestDatabasePattern(name: string): boolean {
  return name.startsWith(PREFIX);
}

/** Names belonging to ONE run: `<templateName>_<worker>` clones plus nothing else. */
export function selectRunWorkerDatabases(names: readonly string[], templateName: string): string[] {
  assertTestDatabaseName(templateName);
  const prefix = `${templateName}_`;
  return names.filter(
    (name) => name.startsWith(prefix) && /^[0-9]+$/.test(name.slice(prefix.length)),
  );
}

/** Worker identifier: Vitest's pool slot (1..maxWorkers, reused across files). */
export function readWorkerId(env: Record<string, string | undefined>): string {
  const raw = env.VITEST_POOL_ID ?? env.VITEST_WORKER_ID ?? "1";
  return /^[0-9]+$/.test(raw) ? raw : "1";
}

export function workerDatabaseName(templateName: string, workerId: string): string {
  assertTestDatabaseName(templateName);
  const name = `${templateName}_${workerId}`;
  assertTestDatabaseName(name);
  return name;
}

type QueryFn = (sql: string) => Promise<unknown>;

/**
 * Runs `CREATE DATABASE <name> TEMPLATE <template>`. Retries on 55006 (template in use,
 * e.g. another worker is cloning at the same moment); treats 42P04 (already exists) as success.
 */
export async function cloneDatabase(
  query: QueryFn,
  template: string,
  name: string,
  options: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  assertTestDatabaseName(template);
  assertTestDatabaseName(name);

  const attempts = options.attempts ?? 8;
  const delayMs = options.delayMs ?? 50;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const sql = `CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(template)}`;

  for (let attempt = 1; ; attempt++) {
    try {
      await query(sql);
      return;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "42P04") {
        return;
      }

      if (code !== "55006") {
        throw error;
      }

      if (attempt >= attempts) {
        throw new Error(
          `Could not clone template database "${template}" into "${name}": the template is still in use by another connection (55006) after ${attempts} attempts.`,
          { cause: error },
        );
      }

      // Linear backoff gives the other connection time to release the template.
      await sleep(delayMs * attempt);
    }
  }
}

const workerDatabases = new Map<string, Promise<string>>();

/**
 * Returns the URL of this worker's private clone of the template database, creating it on first use.
 * Call from a test file: `getWorkerDatabaseUrl(inject)` (pass Vitest's `inject`).
 */
export function getWorkerDatabaseUrl(
  inject: (key: never) => unknown,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const read = inject as unknown as (key: string) => string | undefined;
  const template = read(TEMPLATE_DATABASE_NAME_KEY);
  if (template === undefined) {
    return Promise.reject(
      new Error(
        `"${TEMPLATE_DATABASE_NAME_KEY}" was not provided: add globalSetup ["@makerkit/booking-testing/integration"] to the integration project.`,
      ),
    );
  }
  const name = workerDatabaseName(template, readWorkerId(env));
  const serverUrl = readTestDatabaseUrl(env);

  // Memoised per worker so every test file in the worker shares one clone; a failed clone is
  // forgotten so the next caller retries instead of inheriting the rejection.
  let pending = workerDatabases.get(name);
  if (pending === undefined) {
    pending = createWorkerDatabase(serverUrl, template, name);
    workerDatabases.set(name, pending);
    pending.catch(() => workerDatabases.delete(name));
  }

  return pending;
}

async function createWorkerDatabase(
  serverUrl: string,
  template: string,
  name: string,
): Promise<string> {
  await withClient(serverUrl, (client) =>
    cloneDatabase((sql) => client.query(sql), template, name),
  );
  return withDatabase(serverUrl, name);
}

/** Drops the template and every worker database of this run (and nothing else). */
export async function dropRunDatabases(serverUrl: string, templateName: string): Promise<void> {
  assertTestDatabaseName(templateName);
  await withClient(serverUrl, async (client) => {
    // The LIKE only narrows the candidates; `selectRunWorkerDatabases` makes the exact choice.
    const result = await client.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname LIKE $1 ESCAPE '\\'",
      [`${templateName.replaceAll("_", "\\_")}\\_%`],
    );
    const candidates = result.rows.map((row) => row.datname);

    const names = [...selectRunWorkerDatabases(candidates, templateName), templateName];
    for (const name of names) {
      await dropTestDatabase(client, name);
    }
  });
}

/** Vitest globalSetup: `setup` provides the template, the returned function is the teardown. */
export async function setup(
  project: ProjectLike,
  options: IntegrationSetupOptions = {},
): Promise<() => Promise<void>> {
  const serverUrl = readTestDatabaseUrl(process.env);
  const template = await createTemplateDatabase(serverUrl, options);

  const target = project as unknown as { provide(key: string, value: string): void };
  target.provide(TEMPLATE_DATABASE_NAME_KEY, template.name);
  target.provide(TEMPLATE_DATABASE_URL_KEY, template.url);

  return () => dropRunDatabases(serverUrl, template.name);
}
export default setup;
