import {
  TEST_DATABASE_LIKE_PATTERN,
  assertTestDatabaseName,
  quoteIdent,
  readTestDatabaseUrl,
  withClient,
} from "./worker-databases.ts";

/** Drops every leftover `booking_test_*` database. Run via `vp run test:db:clean`. */
const serverUrl = readTestDatabaseUrl(process.env);

await withClient(serverUrl, async (client) => {
  const result = await client.query<{ datname: string }>(
    "SELECT datname FROM pg_database WHERE datname LIKE $1 ESCAPE '\\' ORDER BY datname",
    [TEST_DATABASE_LIKE_PATTERN],
  );

  if (result.rows.length === 0) {
    console.log("No leftover test databases.");
  }

  for (const { datname } of result.rows) {
    // The LIKE pattern is broader than the guard (it admits any characters after the prefix), so every
    // candidate is re-checked before it is dropped.
    try {
      assertTestDatabaseName(datname);
    } catch {
      console.warn(`Skipping "${datname}": not a name this tool creates.`);
      continue;
    }

    await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(datname)} WITH (FORCE)`);
    console.log(`Dropped ${datname}`);
  }
});
