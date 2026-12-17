import { BookingError } from "@makerkit/booking";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { parseArgs } from "../src/cli/args.ts";
import { migrateCommand } from "../src/cli/migrate.ts";
import { migrationSql } from "./helpers/session.ts";
import { assertPackageBuilt } from "./helpers/built-package.ts";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  end: vi.fn(),
  migrate: vi.fn(),
  construct: vi.fn(),
}));
vi.mock("pg", () => ({
  Client: class {
    constructor(options: unknown) {
      mocks.construct(options);
    }
    connect = mocks.connect;
    end = mocks.end;
  },
}));
vi.mock("@makerkit/stack-kit/sql", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@makerkit/stack-kit/sql")>()),
  migrate: mocks.migrate,
}));

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = resolve(root, "dist/cli.mjs");
let scratch: string;
beforeAll(async () => {
  assertPackageBuilt(root);
  scratch = await mkdtemp(resolve(tmpdir(), "booking-cli-"));
}, 30_000);
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

function run(argv: string[], extraEnv: NodeJS.ProcessEnv = {}, nodeArgs: string[] = []) {
  const output = resolve(scratch, "stdout");
  const errors = resolve(scratch, "stderr");
  const out = openSync(output, "w");
  const err = openSync(errors, "w");
  try {
    const result = spawnSync(process.execPath, [...nodeArgs, cli, ...argv], {
      cwd: root,
      stdio: ["ignore", out, err],
      timeout: 15_000,
      env: { ...process.env, DATABASE_URL: "", ...extraEnv },
    });
    if (result.error) throw result.error;
    return {
      status: result.status,
      stdout: readFileSync(output, "utf8"),
      stderr: readFileSync(errors, "utf8"),
    };
  } finally {
    closeSync(out);
    closeSync(err);
  }
}

describe("CLI argument contract", () => {
  it("defaults the schema and preserves explicit connection and schema values", () => {
    expect(parseArgs(["sql"])).toEqual({ command: "sql", schema: "booking" });
    expect(parseArgs(["migrate"])).toEqual({ command: "migrate", schema: "booking" });
    expect(
      parseArgs(["migrate", "--connection-string", "postgres://private", "--schema", "Case"]),
    ).toEqual({
      command: "migrate",
      schema: "Case",
      connectionString: "postgres://private",
    });
  });
  it.each([
    [],
    ["export"],
    ["sql", "--unknown"],
    ["sql", "--connection-string", "secret"],
    ["migrate", "--schema"],
    ["sql", "--schema", ""],
    ["sql", "--schema", "--other"],
    ["sql", "--schema", "one", "--schema", "two"],
    ["migrate", "secret"],
    ["migrate", "--connection-string", "one", "--connection-string", "two"],
  ])("rejects unsupported or incomplete arguments %j", (...argv) => {
    expect(() => parseArgs(argv)).toThrow("Usage: makerkit-booking");
  });
});

describe("CLI session ownership", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.migrate.mockResolvedValue({ version: 1, applied: [{}] });
  });
  it.each([
    [{ connectionString: "explicit", databaseUrl: "environment" }, "explicit"],
    [{ databaseUrl: "environment" }, "environment"],
  ] as const)(
    "uses connection precedence and one connected session %j",
    async (options, selected) => {
      expect(await migrateCommand({ schema: "Case", ...options })).toEqual({
        version: 1,
        appliedCount: 1,
      });
      expect(mocks.construct).toHaveBeenCalledExactlyOnceWith({ connectionString: selected });
      expect(mocks.connect).toHaveBeenCalledOnce();
      expect(mocks.migrate).toHaveBeenCalledExactlyOnceWith({
        executor: expect.anything(),
        migrations: expect.objectContaining({ namespace: "core" }),
        schema: "Case",
      });
      expect(mocks.end).toHaveBeenCalledOnce();
      expect(mocks.connect.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.migrate.mock.invocationCallOrder[0]!,
      );
      expect(mocks.migrate.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.end.mock.invocationCallOrder[0]!,
      );
    },
  );
  it("requires a connection string before loading or constructing a driver", async () => {
    await expect(migrateCommand({ schema: "booking" })).rejects.toThrow("DATABASE_URL");
    expect(mocks.construct).not.toHaveBeenCalled();
  });
  it.each(["construct", "connect", "migrate", "end"] as const)(
    "sanitizes %s failures and closes constructed clients",
    async (stage) => {
      if (stage === "construct")
        mocks.construct.mockImplementation(() => {
          throw new Error("private password SQL");
        });
      else mocks[stage].mockRejectedValue(new Error("private password SQL"));
      const error: unknown = await migrateCommand({
        schema: "booking",
        connectionString: "private",
      }).catch((e: unknown) => e);
      const reasons = {
        construct: "connection_failed",
        connect: "connection_failed",
        migrate: "migration_failed",
        end: "connection_close_failed",
      };
      expect(error).toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: reasons[stage] },
      });
      expect(JSON.stringify(error)).not.toMatch(/private password SQL/);
      expect(mocks.end).toHaveBeenCalledTimes(stage === "construct" ? 0 : 1);
    },
  );
  it.each(["migration_checksum_mismatch", "btree_gist_unavailable"])(
    "preserves %s even if closing the session also fails",
    async (reason) => {
      const error = new BookingError("ADAPTER_ERROR", "Known migration error", {
        details: { reason, value: "core/1" },
      });
      mocks.migrate.mockRejectedValue(error);
      mocks.end.mockRejectedValue(new Error("private cleanup failure"));
      await expect(migrateCommand({ schema: "booking", connectionString: "private" })).rejects.toBe(
        error,
      );
    },
  );
});

describe("packaged CLI", () => {
  it("ships an executable entry and emits exactly the canonical SQL without a connection", async () => {
    expect(await readFile(cli, "utf8")).toMatch(/^#!\/usr\/bin\/env node\n/);
    const result = run(["sql", "--schema", "Custom_Case"], {
      DATABASE_URL: "not a valid connection secret",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(await migrationSql("Custom_Case"));
    const pkg = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as {
      bin: Record<string, string>;
    };
    expect(pkg.bin["makerkit-booking"]).toBe("./dist/cli.mjs");
  });
  it.each([
    ["unknown-secret"],
    ["sql", "--schema", "secret; SELECT password"],
    ["migrate", "--connection-string"],
    ["migrate"],
    ["sql", "--connection-string", "postgres://password-secret"],
  ])("fails safely with no SQL or secrets on stdout %j", (...argv) => {
    const result = run(argv);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toMatch(/secret|password|SELECT/);
    expect(result.stderr.length).toBeGreaterThan(0);
  });
  it("fails safely on driver connection errors", () => {
    const result = run([
      "migrate",
      "--connection-string",
      "postgres://private-password@127.0.0.1:1/missing",
    ]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("[connection_failed]");
    expect(result.stderr).not.toMatch(/private-password|127\.0\.0\.1/);
  });
  it("keeps sql functional without pg and gives migrate an actionable optional-driver error", async () => {
    const loader = resolve(scratch, "no-pg.mjs");
    await writeFile(
      loader,
      `export async function resolve(specifier, context, next) {
      if (specifier === 'pg') throw new Error('private missing driver');
      return next(specifier, context);
    }`,
    );
    const nodeArgs = ["--no-warnings", "--experimental-loader", pathToFileURL(loader).href];
    expect(run(["sql"], {}, nodeArgs).status).toBe(0);
    const result = run(["migrate", "--connection-string", "private"], {}, nodeArgs);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Install pg");
    expect(result.stderr).not.toContain("private");
  });
  it("keeps the runtime import graph free of CLI, filesystem and subprocess modules", async () => {
    const visited = new Set<string>();
    async function visit(file: string): Promise<void> {
      if (visited.has(file)) return;
      visited.add(file);
      const source = await readFile(file, "utf8");
      for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["']([^"']+)["']/g)) {
        const specifier = match[1]!;
        expect(specifier).not.toMatch(/(?:^|\/)(?:cli|fs|child_process)(?:[/.]|$)/);
        expect(specifier).not.toMatch(/^node:(?:fs|child_process)(?:\/|$)/);
        if (specifier.startsWith(".")) await visit(resolve(dirname(file), specifier));
      }
    }
    await visit(resolve(root, "dist/index.mjs"));
    expect(visited.has(cli)).toBe(false);
  });
});
