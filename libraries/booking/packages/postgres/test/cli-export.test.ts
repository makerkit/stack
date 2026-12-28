import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { parseArgs } from "../src/cli/args.ts";
import { exportDrizzleKit } from "../src/cli/export-drizzle-kit.ts";
import { migrationSql } from "./helpers/session.ts";
import { assertPackageBuilt } from "./helpers/built-package.ts";

let scratch: string;
let output: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(await realpath(tmpdir()), "booking-export-"));
  output = join(scratch, "drizzle");
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function journal(contents: unknown): Promise<void> {
  await mkdir(join(output, "meta"), { recursive: true });
  await writeFile(join(output, "meta/_journal.json"), JSON.stringify(contents));
}
const entry = { idx: 0, version: "7", when: 1, tag: "0000_app", breakpoints: true };
const existing = { version: "7", dialect: "postgresql", entries: [entry] };

describe("Drizzle custom migration export (DEC005: file contract, no drizzle-kit execution)", () => {
  it("parses export with a required destination and optional schema in either order", () => {
    expect(parseArgs(["export", "--drizzle-kit", "./drizzle"])).toEqual({
      command: "export",
      schema: "booking",
      directory: "./drizzle",
    });
    expect(parseArgs(["export", "--schema", "Custom", "--drizzle-kit", "./drizzle"])).toEqual({
      command: "export",
      schema: "Custom",
      directory: "./drizzle",
    });
  });
  it.each([
    ["export"],
    ["export", "--schema", "Custom"],
    ["export", "--drizzle-kit"],
    ["export", "--drizzle-kit", ""],
    ["sql", "--drizzle-kit", "directory"],
    ["export", "--connection-string", "private"],
    ["export", "--drizzle-kit", "one", "--drizzle-kit", "two"],
    ["export", "--drizzle-kit-bin", "private"],
  ])("rejects unsupported arguments %j", (...argv) => {
    expect(() => parseArgs(argv)).toThrow("Usage: makerkit-booking");
  });
  it.each([undefined, "Custom_Case"])(
    "writes canonical SQL and a v7 journal for %s",
    async (schema) => {
      const input = { directory: output, ...(schema === undefined ? {} : { schema }) };
      const result = await exportDrizzleKit(input);
      expect(result.paths).toEqual([
        join(output, "0000_booking_v3.sql"),
        join(output, "meta/_journal.json"),
      ]);
      expect(await readFile(result.paths[0]!, "utf8")).toBe(await migrationSql(schema));
      const metadata: unknown = JSON.parse(await readFile(result.paths[1]!, "utf8"));
      expect(metadata).toEqual({
        version: "7",
        dialect: "postgresql",
        entries: [
          {
            idx: 0,
            version: "7",
            when: expect.any(Number),
            tag: "0000_booking_v3",
            breakpoints: true,
          },
        ],
      });
      expect(await readdir(output)).toEqual(["0000_booking_v3.sql", "meta"]);
      expect(await readdir(join(output, "meta"))).toEqual(["_journal.json"]);
    },
  );
  it("appends to an existing journal and preserves unrelated SQL, snapshots and metadata", async () => {
    // A future timestamp proves ordering does not depend on the current wall clock.
    const previous = { ...entry, when: 8_000_000_000_000_000 };
    await journal({ ...existing, entries: [previous], custom: "preserved" });
    await writeFile(join(output, "0000_app.sql"), "-- app owned\n");
    await writeFile(join(output, "meta/0000_snapshot.json"), "app snapshot");
    const result = await exportDrizzleKit({ directory: output });
    expect(await readFile(join(output, "0000_app.sql"), "utf8")).toBe("-- app owned\n");
    expect(await readFile(join(output, "meta/0000_snapshot.json"), "utf8")).toBe("app snapshot");
    expect(JSON.parse(await readFile(result.paths[1]!, "utf8"))).toEqual({
      ...existing,
      custom: "preserved",
      entries: [
        previous,
        {
          idx: 1,
          version: "7",
          when: previous.when + 1,
          tag: "0001_booking_v3",
          breakpoints: true,
        },
      ],
    });
    expect(result.paths[0]).toBe(join(output, "0001_booking_v3.sql"));
    const before = await readFile(result.paths[1]!, "utf8");
    await expect(exportDrizzleKit({ directory: output })).rejects.toMatchObject({
      details: { reason: "export_conflict" },
    });
    expect(await readFile(result.paths[1]!, "utf8")).toBe(before);
  });
  it.each(["0001_booking", "0001_booking_v1", "0001_booking_v2"])(
    "upgrades a %s export without replacing it",
    async (tag) => {
      const old = { ...entry, idx: 1, when: 2, tag };
      await journal({ ...existing, entries: [entry, old] });
      const result = await exportDrizzleKit({ directory: output });
      expect(result.paths[0]).toBe(join(output, "0002_booking_v3.sql"));
      expect(JSON.parse(await readFile(result.paths[1]!, "utf8")).entries).toMatchObject([
        entry,
        old,
        { idx: 2, tag: "0002_booking_v3" },
      ]);
    },
  );
  it.each(["0001_booking_v3", "0001_booking_v4"])(
    "refuses to overwrite an existing %s export",
    async (tag) => {
      const legacy = { ...entry, idx: 1, when: 2, tag };
      await journal({ ...existing, entries: [entry, legacy] });
      const path = join(output, "meta/_journal.json");
      const before = await readFile(path, "utf8");
      await expect(exportDrizzleKit({ directory: output })).rejects.toMatchObject({
        details: { reason: "export_conflict" },
      });
      expect(await readFile(path, "utf8")).toBe(before);
    },
  );
  it.each([
    null,
    {},
    { ...existing, version: "6" },
    { ...existing, dialect: "sqlite" },
    { ...existing, entries: [null] },
    { ...existing, entries: [{ ...entry, idx: 2 }] },
    { ...existing, entries: [{ ...entry, tag: "../outside" }] },
    { ...existing, entries: [entry, { ...entry, idx: 1 }] },
    { ...existing, entries: [{ ...entry, when: -1 }] },
    { ...existing, entries: [{ ...entry, breakpoints: "yes" }] },
  ])("refuses unsupported journals before creating SQL: %j", async (value) => {
    await journal(value);
    const before = await readFile(join(output, "meta/_journal.json"), "utf8");
    await expect(exportDrizzleKit({ directory: output })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
    });
    expect(await readFile(join(output, "meta/_journal.json"), "utf8")).toBe(before);
    expect(await readdir(output)).toEqual(["meta"]);
  });
  it("sanitizes invalid JSON without echoing file contents", async () => {
    await journal(existing);
    await writeFile(join(output, "meta/_journal.json"), "private credential invalid JSON");
    await expect(exportDrizzleKit({ directory: output })).rejects.toMatchObject({
      details: { reason: "export_failed", value: "export" },
    });
    expect(await readdir(output)).toEqual(["meta"]);
  });
  it("rejects invalid schemas before creating any output", async () => {
    await expect(exportDrizzleKit({ directory: output, schema: "bad; SQL" })).rejects.toMatchObject(
      { code: "INVALID_SCHEMA" },
    );
    expect(await readdir(scratch)).toEqual([]);
  });
  it.each(["0000_booking_v3.sql", ".booking-export.lock", "meta/.booking-journal.tmp"])(
    "preserves conflicting artifact %s",
    async (name) => {
      await mkdir(join(output, "meta"), { recursive: true });
      await writeFile(join(output, name), "private existing data");
      await expect(exportDrizzleKit({ directory: output })).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
      });
      expect(await readFile(join(output, name), "utf8")).toBe("private existing data");
      if (name !== "0000_booking_v3.sql")
        await expect(readFile(join(output, "0000_booking_v3.sql"))).rejects.toMatchObject({
          code: "ENOENT",
        });
    },
  );
  it.each(["root", "ancestor", "meta", "journal", "sql"])(
    "refuses a symlink at %s without modifying its target",
    async (location) => {
      const outside = join(scratch, "outside");
      await mkdir(outside);
      await writeFile(join(outside, "sentinel"), "untouched");
      if (location === "root" || location === "ancestor") {
        await symlink(outside, output);
        if (location === "ancestor") output = join(output, "nested");
      } else {
        await mkdir(output);
        if (location === "meta") await symlink(outside, join(output, "meta"));
        else if (location === "sql")
          await symlink(join(outside, "sentinel"), join(output, "0000_booking_v3.sql"));
        else {
          await mkdir(join(output, "meta"));
          await symlink(join(outside, "sentinel"), join(output, "meta/_journal.json"));
        }
      }
      await expect(exportDrizzleKit({ directory: output })).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
      });
      expect(await readdir(outside)).toEqual(["sentinel"]);
      expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("untouched");
    },
  );
  it("refuses non-file journals and non-directory destinations", async () => {
    await mkdir(join(output, "meta/_journal.json"), { recursive: true });
    await expect(exportDrizzleKit({ directory: output })).rejects.toMatchObject({
      details: { reason: "export_path_unsafe" },
    });
    await rm(output, { recursive: true });
    await writeFile(output, "unchanged");
    await expect(exportDrizzleKit({ directory: output })).rejects.toMatchObject({
      details: { reason: "export_path_unsafe" },
    });
    expect(await readFile(output, "utf8")).toBe("unchanged");
  });
});

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
let cliScratch: string;
beforeAll(async () => {
  assertPackageBuilt(packageRoot);
  cliScratch = await mkdtemp(join(await realpath(tmpdir()), "booking-export-cli-"));
}, 30_000);
afterAll(async () => {
  if (cliScratch) await rm(cliScratch, { recursive: true, force: true });
});

it("exports through the built CLI without pg, a connection, or shell interpretation", async () => {
  const destination = join(cliScratch, "spaces; $(touch forbidden)");
  const out = openSync(join(cliScratch, "stdout"), "w");
  const err = openSync(join(cliScratch, "stderr"), "w");
  try {
    const result = spawnSync(
      process.execPath,
      [
        join(packageRoot, "dist/cli.mjs"),
        "export",
        "--drizzle-kit",
        destination,
        "--schema",
        "CLI_Custom",
      ],
      {
        stdio: ["ignore", out, err],
        env: { ...process.env, DATABASE_URL: "private-invalid" },
        timeout: 15_000,
      },
    );
    if (result.error) throw result.error;
    expect(result.status).toBe(0);
    expect(readFileSync(join(cliScratch, "stdout"), "utf8")).toBe("");
    const diagnostics = readFileSync(join(cliScratch, "stderr"), "utf8");
    expect(diagnostics).toContain("0000_booking_v3.sql");
    expect(diagnostics).toContain("_journal.json");
    expect(diagnostics).not.toContain("private-invalid");
    expect(await readFile(join(destination, "0000_booking_v3.sql"), "utf8")).toBe(
      await migrationSql("CLI_Custom"),
    );
  } finally {
    closeSync(out);
    closeSync(err);
  }
});

it("PS7: names a stale export lock and explains removal", async () => {
  await mkdir(output);
  const path = join(output, ".booking-export.lock");
  await writeFile(path, "");
  await expect(exportDrizzleKit({ directory: output })).rejects.toMatchObject({
    code: "ADAPTER_ERROR",
    message: expect.stringMatching(/\.booking-export\.lock.*remove/i),
    details: { reason: "export_locked" },
  });
  expect(await readFile(path, "utf8")).toBe("");
});
