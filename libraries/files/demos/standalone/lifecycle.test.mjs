import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { describeFile } from "@makerkit/files/browser";
import { postgresFilesStore } from "@makerkit/files/postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import {
  first,
  other,
  claimRecord,
  migrate,
  openRecord,
  poolForDemo,
  recordOwner,
  services,
  transaction,
} from "./database.mjs";

if (!process.env.STACK_TEST_DATABASE_URL) {
  throw new Error(
    "Set STACK_TEST_DATABASE_URL to a disposable PostgreSQL database for the Files lifecycle suite.",
  );
}
const schema = `files_test_${crypto.randomUUID().replaceAll("-", "")}`;
const pool = poolForDemo(schema, process.env.STACK_TEST_DATABASE_URL);
before(() => migrate(pool, schema));
beforeEach(() => pool.query("TRUNCATE file, record, import_source"));
after(async () => {
  await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
  await pool.end();
});

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

// Model only storage I/O here. Database races run against independent pg clients.
function fakeStorage() {
  const sessions = new Map();
  const objects = new Map();
  const faults = { create: false, complete: false, remove: false };
  const etag = '"test-etag"';
  const storage = {
    async create(key, uploadMarker) {
      const id = crypto.randomUUID();
      sessions.set(id, { key, uploadMarker, parts: new Map() });
      if (faults.create) {
        faults.create = false;
        throw new Error("create response lost");
      }
      return id;
    },
    async list(_key, id) {
      const upload = sessions.get(id);
      if (!upload) throw new Error("NoSuchUpload");
      return Array.from(upload.parts, ([number, bytes]) => ({
        number,
        size: bytes.byteLength,
        etag,
      }));
    },
    async sign({ key, uploadId, number }) {
      return { url: `https://s3.invalid/${key}/${uploadId}/${number}`, headers: {} };
    },
    async complete({ key, uploadId }) {
      const upload = sessions.get(uploadId);
      if (!upload) throw new Error("NoSuchUpload");
      const blob = new Blob([...upload.parts.values()]);
      objects.set(key, { uploadMarker: upload.uploadMarker, etag, size: blob.size, blob });
      sessions.delete(uploadId);
      if (faults.complete) {
        faults.complete = false;
        throw new Error("complete response lost");
      }
    },
    async abort(_key, id) {
      sessions.delete(id);
    },
    async stat(key) {
      return objects.get(key) ?? null;
    },
    async open(key) {
      return objects.get(key).blob.stream();
    },
    async remove(key) {
      if (faults.remove) {
        faults.remove = false;
        throw new Error("delete unavailable");
      }
      objects.delete(key);
    },
  };
  function put(url, bytes) {
    const pieces = new URL(url).pathname.split("/");
    sessions.get(pieces.at(-2)).parts.set(Number(pieces.at(-1)), bytes);
  }
  return { storage, faults, objects, put };
}

function fixture() {
  const io = fakeStorage();
  let time = Date.now();
  const sdk = services(pool, {
    storage: io.storage,
    clock: { now: () => new Date(time) },
    prefix: schema,
    schema,
  });
  return {
    ...sdk,
    ...io,
    north: sdk.files.forTenant(first.tenantId),
    south: sdk.files.forTenant(other.tenantId),
    advance: (ms) => {
      time += ms;
    },
    now: () => time,
  };
}

const synthetic = new File(["alpha"], "data.csv", { type: "text/csv" });
const sameNameAndSize = new File(["bravo"], synthetic.name, { type: synthetic.type });
const declaration = await describeFile(synthetic);
const wrongDeclaration = await describeFile(sameNameAndSize);
const data = new Uint8Array(await synthetic.arrayBuffer());
const actorId = first.actorId;
const uploadRequest = () => ({ actorId, requestKey: crypto.randomUUID(), declaration });
const refusal = (code) => ({ code });

async function putPart(f, id, bytes = data) {
  const signed = await f.north.signPart({ actorId, id, number: 1, sha256: declaration.sha256 });
  f.put(signed.url, bytes);
  return signed;
}

async function readyFile(f) {
  const { id } = await f.north.start(uploadRequest());
  await putPart(f, id);
  assert.deepEqual(await f.north.complete({ actorId, id }), { status: "verifying" });
  assert.equal((await f.files.verifyNext()).status, "verified");
  const { identity } = await f.north.complete({ actorId, id });
  return { id, actorId, owner: recordOwner(id), identity };
}

void test("lost initiation and concurrent retries reuse one logical file and one usable upload", async () => {
  const f = fixture();
  const request = uploadRequest();
  f.faults.create = true;
  await assert.rejects(f.north.start(request), /create response lost/);
  const [left, right] = await Promise.all([f.north.start(request), f.north.start(request)]);
  assert.equal(left.id, right.id);
  await assert.rejects(
    f.north.start({ ...request, declaration: wrongDeclaration }),
    refusal("CONFLICT"),
  );
  await putPart(f, left.id);
  assert.equal(
    (await f.north.resume({ actorId, id: right.id, sha256: declaration.sha256 })).parts.length,
    1,
  );
  assert.deepEqual(await f.north.abort({ actorId, id: left.id }), { status: "aborted" });
});

void test("resume refuses another tenant, changed bytes and expired access", async () => {
  const f = fixture();
  const { id, expiresAt } = await f.north.start(uploadRequest());
  await assert.rejects(
    f.south.resume({ actorId: other.actorId, id, sha256: declaration.sha256 }),
    refusal("NOT_FOUND"),
  );
  await assert.rejects(f.south.complete({ actorId: other.actorId, id }), refusal("NOT_FOUND"));
  await assert.rejects(
    f.north.resume({ actorId, id, sha256: wrongDeclaration.sha256 }),
    refusal("CONFLICT"),
  );

  f.advance(Date.parse(expiresAt) - f.now() - 2_000);
  const signed = await putPart(f, id);
  assert.equal(signed.expiresAt, expiresAt);
  f.advance(2_000);
  await assert.rejects(putPart(f, id), refusal("EXPIRED"));
  await f.north.abort({ actorId, id });
});

void test("concurrent completion recovers a lost storage response and verifies once", async () => {
  const f = fixture();
  const { id } = await f.north.start(uploadRequest());
  await putPart(f, id);
  f.faults.complete = true;
  const request = { actorId, id };
  const [left, right] = await Promise.all([f.north.complete(request), f.north.complete(request)]);
  assert.deepEqual(left, { status: "verifying" });
  assert.deepEqual(right, left);
  assert.equal((await f.files.verifyNext()).status, "verified");
  assert.deepEqual(await f.files.verifyNext(), { status: "idle" });
  const { identity } = await f.north.complete(request);
  assert.equal(identity.sha256, declaration.sha256);
});

void test("uploaded bytes must match the declared digest before a claim", async () => {
  const f = fixture();
  const { id } = await f.north.start(uploadRequest());
  await putPart(f, id, new Uint8Array(await sameNameAndSize.arrayBuffer()));
  assert.deepEqual(await f.north.complete({ actorId, id }), { status: "verifying" });
  const verdict = await f.files.verifyNext();
  assert.equal(verdict.status, "rejected");
  assert.equal(verdict.reason, "digest_mismatch");
  await assert.rejects(f.north.complete({ actorId, id }), refusal("VERIFICATION_FAILED"));
  await assert.rejects(
    transaction(pool, (tx) =>
      f.north.inTransaction(tx).claim({ actorId, id, owner: recordOwner(id) }),
    ),
    refusal("VERIFICATION_FAILED"),
  );
  assert.equal((await f.files.sweep()).deleted, 1);
});

void test("two verification workers lease different uploaded files", async () => {
  const f = fixture();
  const ids = [];
  for (let index = 0; index < 2; index++) {
    const { id } = await f.north.start(uploadRequest());
    await putPart(f, id);
    await f.north.complete({ actorId, id });
    ids.push(id);
    f.advance(1);
  }
  const entered = deferred();
  const proceed = deferred();
  const open = f.storage.open.bind(f.storage);
  f.storage.open = async (key, object) => {
    if (key.endsWith(ids[0])) {
      entered.resolve();
      await proceed.promise;
    }
    return open(key, object);
  };
  const firstWorker = f.files.verifyNext();
  await entered.promise;
  try {
    assert.deepEqual(await f.files.verifyNext(), {
      status: "verified",
      tenantId: first.tenantId,
      id: ids[1],
    });
    assert.deepEqual(await f.files.verifyNext(), { status: "idle" });
  } finally {
    proceed.resolve();
  }
  assert.equal((await firstWorker).id, ids[0]);
});

void test("claim and record write roll back together, then tenant and owner gate the download", async () => {
  const f = fixture();
  const input = await readyFile(f);
  const owned = { actorId, id: input.id, owner: input.owner };
  await assert.rejects(
    transaction(pool, async (tx) => {
      await tx.query("INSERT INTO record VALUES ($1,$2)", [first.tenantId, input.id]);
      await f.north.inTransaction(tx).claim(owned);
      throw new Error("rollback");
    }),
    /rollback/,
  );
  assert.equal(await openRecord({ scope: first, id: input.id, files: f.files, pool }), null);
  await assert.rejects(f.north.open(owned), refusal("NOT_FOUND"));

  await assert.rejects(
    claimRecord({ scope: other, id: input.id, files: f.files, pool }),
    refusal("NOT_FOUND"),
  );
  await claimRecord({ scope: first, id: input.id, files: f.files, pool });
  assert.equal(await openRecord({ scope: other, id: input.id, files: f.files, pool }), null);
  await assert.rejects(f.south.open({ ...owned, actorId: other.actorId }), refusal("NOT_FOUND"));
  await assert.rejects(f.north.open({ ...owned, owner: "wrong-record" }), refusal("NOT_FOUND"));
  const opened = await openRecord({ scope: first, id: input.id, files: f.files, pool });
  assert.equal(await new Response(opened.body).text(), "alpha");
});

void test("a claim holding its transaction wins against cleanup on a separate connection", async () => {
  const f = fixture();
  const input = await readyFile(f);
  const owned = { actorId, id: input.id, owner: input.owner };
  const holding = deferred();
  const proceed = deferred();
  const worker = transaction(pool, async (tx) => {
    await f.north.inTransaction(tx).claim(owned);
    holding.resolve();
    await proceed.promise;
  });
  await holding.promise;
  f.advance(31 * 60 * 1000);

  try {
    assert.deepEqual(await f.files.sweep({ limit: 1 }), { deleted: 0, failed: [] });
  } finally {
    proceed.resolve();
    await worker;
  }
  const opened = await f.north.open(owned);
  assert.equal(await new Response(opened.body).text(), "alpha");
});

void test("cleanup reserves deletion before storage and retries the exact object after failure", async () => {
  const f = fixture();
  const input = await readyFile(f);
  f.advance(31 * 60 * 1000);
  f.faults.remove = true;
  assert.deepEqual(await f.files.sweep(), { deleted: 0, failed: [input.id] });
  await assert.rejects(
    transaction(pool, (tx) =>
      f.north.inTransaction(tx).claim({ actorId, id: input.id, owner: input.owner }),
    ),
    refusal("EXPIRED"),
  );
  assert.equal(f.objects.size, 1);
  f.advance(60_000);
  assert.deepEqual(await f.files.sweep(), { deleted: 1, failed: [] });
  assert.equal(f.objects.size, 0);
});

void test("two cleanup workers lease different due files while storage is stalled", async () => {
  const f = fixture();
  const { id: oldest } = await readyFile(f);
  f.advance(1);
  const { id: second } = await readyFile(f);
  f.advance(31 * 60 * 1000);

  const entered = deferred();
  const proceed = deferred();
  const stat = f.storage.stat.bind(f.storage);
  f.storage.stat = async (key) => {
    if (key.endsWith(oldest)) {
      entered.resolve();
      await proceed.promise;
    }
    return stat(key);
  };
  const firstSweep = f.files.sweep({ limit: 1 });
  await entered.promise;
  try {
    assert.deepEqual(await f.files.sweep({ limit: 1 }), { deleted: 1, failed: [] });
    assert.equal((await f.store.find(first.tenantId, second)).state, "deleted");
    assert.equal((await f.store.find(first.tenantId, oldest)).state, "deleting");
  } finally {
    proceed.resolve();
    assert.deepEqual(await firstSweep, { deleted: 1, failed: [] });
  }
});

for (const successorSettles of [false, true]) {
  void test(`abort checks the outcome after losing its cleanup lease (successor settled: ${successorSettles})`, async () => {
    const f = fixture();
    const { id } = await f.north.start(uploadRequest());
    const input = { actorId, id };
    const abortEntered = deferred();
    const sweepEntered = deferred();
    const releaseAbort = deferred();
    const releaseSweep = deferred();
    const stat = f.storage.stat.bind(f.storage);
    let calls = 0;
    f.storage.stat = async (key) => {
      if (++calls === 1) {
        abortEntered.resolve();
        await releaseAbort.promise;
      } else {
        sweepEntered.resolve();
        await releaseSweep.promise;
      }
      return stat(key);
    };

    const abort = f.north.abort(input);
    const outcome = successorSettles ? abort : assert.rejects(abort, refusal("CONFLICT"));
    await abortEntered.promise;
    f.advance(5 * 60 * 1000);
    const sweep = f.files.sweep({ limit: 1 });
    await sweepEntered.promise;
    try {
      if (successorSettles) {
        releaseSweep.resolve();
        assert.deepEqual(await sweep, { deleted: 1, failed: [] });
      }
      releaseAbort.resolve();
      await outcome;
      assert.equal(
        (await f.store.find(first.tenantId, id)).state,
        successorSettles ? "deleted" : "deleting",
      );
    } finally {
      releaseSweep.resolve();
      releaseAbort.resolve();
      await sweep;
    }
    await f.north.abort(input);
  });
}

void test("reservation retries if a tombstone is pruned after its unique conflict", async () => {
  const f = fixture();
  const { id } = await f.north.start(uploadRequest());
  const prior = await f.store.find(first.tenantId, id);
  await f.north.abort({ actorId, id });
  f.advance(7 * 24 * 60 * 60 * 1000);
  let pruned = false;
  const executor = fromPg(pool);
  const store = postgresFilesStore(
    {
      async query(text, params) {
        const result = await executor.query(text, params);
        if (!result.rows.length && text.includes("INSERT INTO") && !pruned) {
          await f.store.pruneDeleted(f.now(), 1);
          pruned = true;
        }
        return result;
      },
    },
    { schema },
  );
  const freshId = crypto.randomUUID();
  const candidate = {
    ...prior,
    id: freshId,
    objectKey: `${schema}/${freshId}`,
    expiresAt: f.now() + 60_000,
    revision: 0,
    state: "starting",
    uploadId: null,
  };
  assert.deepEqual(await store.reserve(candidate), candidate);
  assert.equal(pruned, true);
});

void test("database-incompatible text is rejected and inconsistent projections cannot be saved", async () => {
  const f = fixture();
  const input = uploadRequest();
  for (const mediaType of ["bad\0type", "\ud800"]) {
    await assert.rejects(
      f.north.start({ ...input, declaration: { ...declaration, mediaType } }),
      refusal("INVALID_INPUT"),
    );
  }
  const { id } = await f.north.start(input);
  await assert.rejects(pool.query("UPDATE file SET revision = 100 WHERE id = $1", [id]), {
    code: "23514",
  });
});

void test("a crash before listing incomplete parts does not block the next resume", async () => {
  const f = fixture();
  const { id } = await f.north.start(uploadRequest());
  const resume = { actorId, id, sha256: declaration.sha256 };
  const stat = f.storage.stat.bind(f.storage);
  f.storage.stat = async () => {
    throw new Error("connection lost after completion reservation");
  };
  await assert.rejects(f.north.complete(resume), /connection lost/);
  f.storage.stat = stat;
  assert.deepEqual((await f.north.resume(resume)).parts, []);
  await putPart(f, id);
  assert.deepEqual(await f.north.complete(resume), { status: "verifying" });
});

void test("packed JavaScript consumers must bind their transaction to claim", async () => {
  const f = fixture();
  const input = await readyFile(f);
  const owned = { actorId, id: input.id, owner: input.owner };
  await assert.rejects(f.north.claim(owned), refusal("TRANSACTION_REQUIRED"));
  await assert.rejects(f.north.open(owned), refusal("NOT_FOUND"));
});

void test("deletion scrubs the declaration and keeps expiry refusals for a week", async () => {
  const f = fixture();
  const request = uploadRequest();
  const { id } = await f.north.start(request);
  await f.north.abort({ actorId, id });
  const tombstone = await f.store.find(first.tenantId, id);
  assert.equal(tombstone.declaration.name, "");
  await assert.rejects(f.north.start(request), refusal("EXPIRED"));
  f.advance(7 * 24 * 60 * 60 * 1000);
  await f.files.sweep();
  assert.equal(await f.store.find(first.tenantId, id), null);
});

void test("completion recovers when the uploaded database write fails after object completion", async () => {
  const f = fixture();
  const { id } = await f.north.start(uploadRequest());
  await putPart(f, id);
  const replace = f.store.replace.bind(f.store);
  f.store.replace = async (previous, next) => {
    if (next.state === "uploaded") throw new Error("database unavailable");
    return replace(previous, next);
  };
  const request = { actorId, id };
  await assert.rejects(f.north.complete(request), /database unavailable/);
  assert.equal(f.objects.size, 1);
  f.store.replace = replace;

  assert.deepEqual(await f.north.complete(request), { status: "verifying" });
  await f.files.verifyNext();
  const { identity } = await f.north.complete(request);
  assert.equal(identity.id, id);
  assert.equal(identity.sha256, declaration.sha256);
});

void test("cleanup's deletion reservation wins against verification still in flight", async () => {
  const f = fixture();
  const { id } = await f.north.start(uploadRequest());
  await putPart(f, id);
  await f.north.complete({ actorId, id });
  const open = f.storage.open.bind(f.storage);
  const stored = deferred();
  const verify = deferred();
  f.storage.open = async (...args) => {
    const body = await open(...args);
    stored.resolve();
    await verify.promise;
    return body;
  };
  const verifying = f.files.verifyNext();
  await stored.promise;

  f.advance(31 * 60 * 1000);
  assert.deepEqual(await f.files.sweep(), { deleted: 1, failed: [] });
  verify.resolve();
  assert.equal((await verifying).status, "lease_lost");
  assert.equal(f.objects.size, 0);
});

for (const crash of [false, true]) {
  void test(`completion recovers from an overlapping incomplete rollback (lost uploaded write: ${crash})`, async () => {
    const f = fixture();
    const { id } = await f.north.start(uploadRequest());
    const request = { actorId, id, sha256: declaration.sha256 };
    const signed = await f.north.signPart({ ...request, number: 1 });
    const rollback = deferred();
    const releaseRollback = deferred();
    const recorded = deferred();
    const releaseWrite = deferred();
    const replace = f.store.replace.bind(f.store);
    f.store.replace = async (previous, next) => {
      if (previous.state === "completing" && next.state === "uploading") {
        rollback.resolve();
        await releaseRollback.promise;
      }
      if (next.state === "uploaded") {
        recorded.resolve();
        await releaseWrite.promise;
        if (crash) throw new Error("uploaded write interrupted");
      }
      return replace(previous, next);
    };
    const early = assert.rejects(f.north.complete(request), refusal("INCOMPLETE"));
    await rollback.promise;
    f.put(signed.url, data);
    const completion = f.north.complete(request);
    await recorded.promise;
    releaseRollback.resolve();
    await early;
    assert.equal((await f.store.find(first.tenantId, id)).state, "uploading");
    assert.equal(f.objects.size, 1);
    releaseWrite.resolve();
    if (crash) {
      await assert.rejects(completion, /uploaded write interrupted/);
    } else {
      assert.deepEqual(await completion, { status: "verifying" });
    }
    f.store.replace = replace;
    const resumed = await f.north.resume(request);
    assert.equal(resumed.session.status, "verifying");
    assert.deepEqual(resumed.parts, []);
    assert.equal((await f.files.verifyNext()).status, "verified");
    const { session } = await f.north.resume(request);
    assert.equal(session.identity.sha256, declaration.sha256);
    assert.equal(Date.parse(session.expiresAt), (await f.store.find(first.tenantId, id)).expiresAt);
    assert.deepEqual(
      await claimRecord({ scope: first, id, files: f.files, pool }),
      session.identity,
    );
  });
}

void test("unswept ready uploads expire on every access while claimed uploads remain replayable", async () => {
  const f = fixture();
  const uploads = [];
  for (const claimed of [false, true]) {
    const request = uploadRequest();
    const { id } = await f.north.start(request);
    await putPart(f, id);
    const access = { actorId, id, sha256: declaration.sha256 };
    await f.north.complete(access);
    await f.files.verifyNext();
    const { identity } = await f.north.complete(access);
    if (claimed) await claimRecord({ scope: first, id, files: f.files, pool });
    uploads.push({ request, access, identity, claimed });
  }
  f.advance(30 * 60 * 1000);
  for (const { request, access, identity, claimed } of uploads) {
    const operations = [
      () => f.north.start(request).then((session) => session.identity),
      () => f.north.resume(access).then(({ session }) => session.identity),
      () => f.north.complete(access).then((result) => result.identity),
      () => claimRecord({ scope: first, id: access.id, files: f.files, pool }),
    ];
    for (const operation of operations) {
      if (claimed) assert.deepEqual(await operation(), identity);
      else await assert.rejects(operation(), refusal("EXPIRED"));
    }
  }
});
