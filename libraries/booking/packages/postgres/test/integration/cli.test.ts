import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import { beforeAll, describe, expect, inject, it } from "vite-plus/test";
import { checkSchema } from "../helpers/session.ts";
import { assertPackageBuilt } from "../helpers/built-package.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cli = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url));
function execute(argv: string[], env: NodeJS.ProcessEnv, status = 0) {
  const scratch = mkdtempSync(resolve(tmpdir(), "booking-cli-integration-"));
  const output = resolve(scratch, "stdout");
  const errors = resolve(scratch, "stderr");
  const out = openSync(output, "w");
  const err = openSync(errors, "w");
  try {
    const result = spawnSync(process.execPath, argv, {
      env,
      stdio: ["ignore", out, err],
      timeout: 20_000,
    });
    if (result.error) throw result.error;
    expect(result.status).toBe(status);
    return { stdout: readFileSync(output, "utf8"), stderr: readFileSync(errors, "utf8") };
  } finally {
    closeSync(out);
    closeSync(err);
    rmSync(scratch, { recursive: true, force: true });
  }
}
beforeAll(() => {
  assertPackageBuilt(root);
});

describe("packaged CLI on PostgreSQL 14/16/18", () => {
  it.each([false, true])(
    "installs and reruns using a dedicated closed session (explicit URL=%s)",
    async (explicit) => {
      const url = await getWorkerDatabaseUrl(inject);
      await withClient(url, async (client) => {
        const schema = `Cli_${randomUUID().replaceAll("-", "")}`;
        const argv = [
          cli,
          "migrate",
          "--schema",
          schema,
          ...(explicit ? ["--connection-string", url] : []),
        ];
        const options = {
          env: { ...process.env, DATABASE_URL: explicit ? "invalid-secret" : url },
        };
        try {
          const first = execute(argv, options.env);
          expect(first.stdout).toBe("");
          expect(first.stderr).toContain("applied 1 migration(s)");
          expect(await checkSchema({ client, schema })).toEqual({ version: 1 });
          const before = (
            await client.query(`SELECT * FROM ${quoteIdent(schema)}.schema_migrations`)
          ).rows;
          const second = execute(argv, options.env);
          expect(second.stdout).toBe("");
          expect(second.stderr).toContain("applied 0 migration(s)");
          expect(
            (await client.query(`SELECT * FROM ${quoteIdent(schema)}.schema_migrations`)).rows,
          ).toEqual(before);
        } finally {
          await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
        }
      });
    },
  );
  it("reports a checksum mismatch and the affected version without driver text", async () => {
    const url = await getWorkerDatabaseUrl(inject);
    await withClient(url, async (client) => {
      const schema = `Cli_${randomUUID().replaceAll("-", "")}`;
      const args = [cli, "migrate", "--schema", schema];
      const env = { ...process.env, DATABASE_URL: url };
      try {
        execute(args, env);
        const ledger = `${quoteIdent(schema)}.schema_migrations`;
        await client.query(`UPDATE ${ledger} SET checksum = repeat('0',64) WHERE version = 1`);
        const failed = execute(args, env, 1);
        expect(failed.stdout).toBe("");
        expect(failed.stderr).toContain("[checksum_mismatch] (core/1)");
        expect(failed.stderr).not.toContain(url);
        expect(
          (await client.query(`SELECT checksum FROM ${ledger} WHERE version = 1`)).rows,
        ).toEqual([{ checksum: "0".repeat(64) }]);
      } finally {
        await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
      }
    });
  });
});
