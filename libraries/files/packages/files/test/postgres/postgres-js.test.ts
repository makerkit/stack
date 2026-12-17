import { migrate } from "@makerkit/stack-kit/sql";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";
import postgres from "postgres";
import { expect, test } from "vite-plus/test";
import { describeFile } from "../../src/browser.ts";
import { createFiles } from "../../src/index.ts";
import { migrations, postgresFilesStore } from "../../src/postgres.ts";
import { memoryStorage } from "../../src/testing.ts";
import { databaseUrl, describeWithDatabase, uniqueSchema } from "./environment.ts";

describeWithDatabase("postgres.js", () => {
  test("a new upload replays its stored record after the state changes", async () => {
    const schema = uniqueSchema();
    const database = postgres(databaseUrl!, { onnotice() {} });
    try {
      const executor = fromPostgresJs(database);
      await migrate({ executor, migrations, schema });
      const files = createFiles({
        store: postgresFilesStore(executor, { schema }),
        storage: memoryStorage(),
        authorize: async () => true,
        policy: {
          admit: async () => ({ partSize: 5 * 1024 ** 2, uploadLifetimeMs: 3_600_000 }),
          unclaimedLifetimeMs: 3_600_000,
        },
      }).forTenant("north");
      const declaration = await describeFile(new File(["alpha"], "data.csv"));
      const input = { actorId: "alice", requestKey: "new", declaration };
      const started = await files.start(input);
      expect(started.status).toBe("uploading");
      expect(await files.start(input)).toEqual(started);
    } finally {
      await database`drop schema if exists ${database(schema)} cascade`;
      await database.end();
    }
  });
});
