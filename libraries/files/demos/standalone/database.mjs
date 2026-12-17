import { createFiles, FilesError } from "@makerkit/files";
import { migrations, postgresFilesStore } from "@makerkit/files/postgres";
import { r2MultipartStorage } from "@makerkit/files/r2";
import { migrate as migrateFiles } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";

export const partSize = 5 * 1024 ** 2;
export const first = { tenantId: "demo-north", actorId: "alice" };
export const other = { tenantId: "demo-south", actorId: "bob" };
export const recordOwner = (id) => `record:${id}`;

export function poolForDemo(schema = "files_demo", connectionString = process.env.DATABASE_URL) {
  if (!connectionString || !/^files_[a-z0-9_]+$/.test(schema)) {
    throw new Error("Use DATABASE_URL and a files_ prefixed demo schema");
  }
  return new pg.Pool({ connectionString, options: `-c search_path=${schema}` });
}

/** Applies the Files migrations and the demo's own tables to one schema. */
export async function migrate(pool, schema = "files_demo") {
  await migrateFiles({ executor: fromPg(pool), migrations, schema });
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "${schema}".record (tenant_id text, id text, PRIMARY KEY (tenant_id, id));
    CREATE TABLE IF NOT EXISTS "${schema}".import_source (
      tenant_id text, id text, file_id text NOT NULL, identity jsonb NOT NULL, phase text NOT NULL,
      PRIMARY KEY (tenant_id, id)
    );
  `);
}

/** Runs `work` in one transaction; its executor is what `inTransaction(tx)` takes. */
export function transaction(pool, work) {
  return fromPg(pool).transaction(work);
}

export function objectStorage() {
  const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = process.env;
  if (!S3_ENDPOINT || !S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
    throw new Error("Set S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY");
  }
  return r2MultipartStorage({
    endpoint: S3_ENDPOINT,
    bucket: S3_BUCKET,
    credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY },
  });
}

export function services(
  pool,
  { storage = objectStorage(), clock, prefix = "files-demo", schema = "files_demo" } = {},
) {
  const store = postgresFilesStore(fromPg(pool), { schema });
  const files = createFiles({
    store,
    storage,
    ...(clock ? { clock } : {}),
    prefix,
    policy: {
      async admit({ declaration }) {
        if (declaration.size > 80 * 1024 ** 2) {
          throw new FilesError("INVALID_INPUT", "Demo limit exceeded.", {
            details: { path: "declaration.size", reason: "too_large" },
          });
        }
        return { partSize, uploadLifetimeMs: 60 * 60 * 1000 };
      },
      unclaimedLifetimeMs: 30 * 60 * 1000,
    },
    authorize: async ({ tenantId, actorId }) =>
      [first, other].some((user) => user.tenantId === tenantId && user.actorId === actorId),
  });
  return { files, store, storage };
}

export function claimRecord({ scope, id, files, pool }) {
  return transaction(pool, async (tx) => {
    await tx.query("INSERT INTO record VALUES ($1,$2) ON CONFLICT DO NOTHING", [
      scope.tenantId,
      id,
    ]);
    return files
      .forTenant(scope.tenantId)
      .inTransaction(tx)
      .claim({ actorId: scope.actorId, id, owner: recordOwner(id) });
  });
}

export async function openRecord({ scope, id, files, pool }) {
  const result = await pool.query("SELECT id FROM record WHERE tenant_id = $1 AND id = $2", [
    scope.tenantId,
    id,
  ]);
  if (!result.rowCount) return null;
  return files
    .forTenant(scope.tenantId)
    .open({ actorId: scope.actorId, id, owner: recordOwner(id) });
}

/** Runs the verification worker until no uploaded file is due. */
export async function verifyUploads(files) {
  const results = [];
  for (;;) {
    const result = await files.verifyNext();
    if (result.status === "idle") return results;
    results.push(result);
  }
}
