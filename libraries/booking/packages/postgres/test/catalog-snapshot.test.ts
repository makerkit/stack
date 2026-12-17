import { describe, expect, it } from "vite-plus/test";
import type { MigrationClient } from "./helpers/session.ts";
import { catalogSnapshot, normalizeCatalogDefinition } from "./helpers/catalog-snapshot.ts";

const normalize = (sql: string) => normalizeCatalogDefinition(sql, "Booking_Custom", "extensions");

describe("catalog snapshot normalization", () => {
  it("normalizes only schema identifier tokens, including quoted mixed case", () => {
    expect(
      normalize('FOREIGN KEY (tenant_id, id) REFERENCES "Booking_Custom".resources(tenant_id, id)'),
    ).toBe("FOREIGN KEY (tenant_id, id) REFERENCES __BOOKING_SCHEMA__.resources(tenant_id, id)");
    expect(normalize("Booking_Custom.resources")).toBe("__BOOKING_SCHEMA__.resources");
    expect(normalize('extensions.gist_text_ops, "extensions".gist_text_ops')).toBe(
      "__BTREE_GIST_SCHEMA__.gist_text_ops, __BTREE_GIST_SCHEMA__.gist_text_ops",
    );
    expect(
      normalize("extensions.other_ops, public.gist_text_ops, Booking_Custom_extra.resources"),
    ).toBe("extensions.other_ops, public.gist_text_ops, Booking_Custom_extra.resources");
    expect(normalizeCatalogDefinition('"ext""schema".gist_text_ops', "booking", 'ext"schema')).toBe(
      "__BTREE_GIST_SCHEMA__.gist_text_ops",
    );
  });

  it("preserves comments with apostrophes while normalizing function references", () => {
    const source = `-- The caller's command uses 'booking.create'.
SELECT 'booking.create' FROM "Booking_Custom".bookings;
/* caller's schema */`;
    expect(normalize(source)).toBe(`-- The caller's command uses 'booking.create'.
SELECT 'booking.create' FROM __BOOKING_SCHEMA__.bookings;
/* caller's schema */`);
  });

  it("preserves constants, escaped quotes, expressions, predicates and whitespace exactly", () => {
    const sql = `CHECK (name <> 'Booking_Custom.resources' AND name <> 'it''s extensions.gist_text_ops')`;
    expect(normalize(sql)).toBe(sql);
    for (const sql of [
      "",
      "CHECK (ends_at > starts_at)",
      "WHERE (blocking)",
      "WHERE (NOT blocking)",
      "'[)'::text",
      "\n  ",
    ])
      expect(normalize(sql)).toBe(sql);
  });

  it("sorts rows, records defaults and never includes extension version or OIDs", async () => {
    const statements: string[] = [];
    const client: MigrationClient = {
      async query(sql) {
        statements.push(sql);
        if (sql.includes("WHERE e.extname"))
          return { rows: [{ name: "btree_gist", schema: "extensions" }] };
        if (sql.includes("a.attnum AS position"))
          return {
            rows: [
              { table: "z", default: "'Booking_Custom.resources'::text", not_null: true },
              { table: "a", default: null, not_null: false },
            ],
          };
        if (sql.includes("pg_get_constraintdef"))
          return { rows: [{ definition: 'REFERENCES "Booking_Custom".resources(id)' }] };
        return { rows: [] };
      },
    };
    const result = await catalogSnapshot(client, "Booking_Custom");
    expect(result).toContain(
      '[extensions]\n{"name":"btree_gist","schema":"__BTREE_GIST_SCHEMA__"}',
    );
    expect(result).toContain(
      '[columns]\n{"table":"a","default":null,"not_null":false}\n{"table":"z"',
    );
    expect(result).toContain("'Booking_Custom.resources'::text");
    expect(result).toContain("REFERENCES __BOOKING_SCHEMA__.resources(id)");
    expect(statements[0]).toBe("BEGIN READ ONLY");
    expect(statements[1]).toBe("SET LOCAL search_path = pg_catalog");
    expect(statements.at(-1)).toBe("ROLLBACK");
    expect(statements.some((sql) => sql.includes("con.contype <> 'n'"))).toBe(true);
  });

  it("restores session state on a catalog failure and propagates the error", async () => {
    const statements: string[] = [];
    const failure = new Error("catalog unavailable");
    const client: MigrationClient = {
      async query(sql) {
        statements.push(sql);
        if (sql.includes("pg_extension")) throw failure;
        return { rows: [] };
      },
    };
    await expect(catalogSnapshot(client)).rejects.toBe(failure);
    expect(statements.at(-1)).toBe("ROLLBACK");
  });

  it("rejects invalid schema names before starting a transaction", async () => {
    const client: MigrationClient = {
      async query() {
        throw new Error("must not query");
      },
    };
    await expect(catalogSnapshot(client, "public")).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });
});

// Exercise the explicit fixture-update entry point without opening a network connection.
describe("explicit catalog fixture update command", () => {
  it.each(["success", "migration failure", "write failure", "invalid arguments"])(
    "handles %s and never drops an application database",
    async (scenario) => {
      const { vi } = await import("vite-plus/test");
      const { fileURLToPath } = await import("node:url");
      const originalArgv = process.argv;
      const drop = vi.fn(async () => {});
      const query = vi.fn(async () => ({ rows: [] }));
      const writeFile = vi.fn(async (_path: URL, _content: string) => {
        if (scenario === "write failure") throw new Error("write failed");
      });
      const migrate = vi.fn(async () => {
        if (scenario === "migration failure") throw new Error("migration failed");
      });
      const createTemplateDatabase = vi.fn(async () => ({ url: "scratch-url", drop }));
      const readTestDatabaseUrl = vi.fn(() => "test-server-url");
      const withClient = vi.fn(
        async (_url: string, run: (client: MigrationClient) => Promise<string>) => run({ query }),
      );
      vi.doMock("node:fs/promises", () => ({ writeFile }));
      vi.doMock("@makerkit/booking-testing/integration", () => ({
        createTemplateDatabase,
        readTestDatabaseUrl,
        withClient,
      }));
      vi.doMock("./helpers/session.ts", () => ({ migrate }));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      process.argv = [
        process.execPath,
        fileURLToPath(new URL("./helpers/catalog-snapshot.ts", import.meta.url)),
        scenario === "invalid arguments" ? "--unexpected" : "--update",
      ];
      vi.resetModules();
      try {
        const run = import("./helpers/catalog-snapshot.ts");
        if (scenario === "success") {
          await run;
          expect(writeFile).toHaveBeenCalledOnce();
          expect(writeFile.mock.calls[0]?.[1]).toBe(
            "[extensions]\n\n\n[tables]\n\n\n[columns]\n\n\n[constraints]\n\n\n[indexes]\n\n",
          );
          expect(log).toHaveBeenCalledOnce();
        } else {
          await expect(run).rejects.toThrow(scenario === "invalid arguments" ? "Usage:" : "failed");
        }
        if (scenario === "invalid arguments") {
          expect(createTemplateDatabase).not.toHaveBeenCalled();
          expect(drop).not.toHaveBeenCalled();
        } else {
          expect(createTemplateDatabase).toHaveBeenCalledWith("test-server-url", {
            pkg: "snapshot",
          });
          expect(withClient).toHaveBeenCalledWith("scratch-url", expect.any(Function));
          expect(drop).toHaveBeenCalledOnce();
        }
        if (scenario === "migration failure" || scenario === "invalid arguments") {
          expect(writeFile).not.toHaveBeenCalled();
        }
      } finally {
        process.argv = originalArgv;
        log.mockRestore();
        vi.doUnmock("node:fs/promises");
        vi.doUnmock("@makerkit/booking-testing/integration");
        vi.doUnmock("./helpers/session.ts");
        vi.resetModules();
      }
    },
  );
});
