import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createForms } from "@makerkit/forms";
import { formsMigrations, postgresFormsStore } from "@makerkit/forms-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { createYjsFormDraft } from "@makerkit/forms-yjs";
import { Pool } from "pg";
import { Doc } from "yjs";
import { connectFormRoom } from "../dist/client.mjs";
import { bundleRoomWorker, editorSocket, startRoomWorker, until } from "./room-fixture.mjs";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
if (!connectionString)
  throw new Error("Set STACK_TEST_DATABASE_URL to a disposable empty database.");

const definition = {
  formatVersion: 1,
  fields: [
    { id: "name", type: "text", label: "Name", required: true },
    { id: "email", type: "email", label: "Email" },
  ],
};

function patchField(draft, id, patch) {
  const result = draft.updateDefinition((snapshot) => {
    assert.equal(snapshot.kind, "ready");
    const fields = snapshot.definition.fields.map((field) => {
      if (field.id === id) return { ...field, ...patch };
      return field;
    });
    return { ...snapshot.definition, fields };
  });
  assert.equal(result.ok, true);
}

function findField(snapshot, id) {
  assert.equal(snapshot.kind, "ready");
  return snapshot.definition.fields.find((field) => field.id === id);
}

const code = await bundleRoomWorker();
const directory = await mkdtemp(join(tmpdir(), "forms-publish-"));
const worker = startRoomWorker(code, directory);
const pool = new Pool({ connectionString });
const docA = new Doc();
const docB = new Doc();
const connections = [];
let installed = false;
try {
  await migrate({ executor: fromPg(pool), migrations: formsMigrations("text") });
  installed = true;

  const store = postgresFormsStore(fromPg(pool), { tenantIdType: "text" });
  const forms = createForms({
    store,
    receiptSecret: "publish-test-receipt-key-32-bytes",
  }).forTenant("tenant");
  const editable = await forms.createForm({ key: "contact", definition });
  const original = await forms.publish({ form: editable });
  const collector = forms.forCollector("respondent");
  const saved = await collector.submit({
    form: original.ref,
    answers: { name: "Respondent" },
    intent: "save",
    idempotencyKey: "original-draft",
  });

  const initialized = await worker.dispatchFetch("http://fixture/initialize", {
    method: "POST",
    body: JSON.stringify(definition),
  });
  assert.equal((await initialized.json()).ok, true);
  const address = await worker.ready;
  const roomId = await (await worker.dispatchFetch("http://fixture/room-id")).json();
  const authorA = connectFormRoom(docA, editorSocket(address, "editor-a"), roomId);
  const authorB = connectFormRoom(docB, editorSocket(address, "editor-b"), roomId);
  connections.push(authorA, authorB);
  const draftA = createYjsFormDraft(docA);
  const draftB = createYjsFormDraft(docB);

  await until(
    () => authorA.getStatus() === "synced" && authorB.getStatus() === "synced",
    "Both editors should be ready.",
  );
  patchField(draftA, "name", { label: "Full name" });
  await until(() => authorA.getStatus() === "synced", "The reviewed edit should be durable.");

  const preview = await (await worker.dispatchFetch("http://fixture/")).json();
  assert.equal(findField(preview, "name").label, "Full name");
  const selectedUrl = "http://fixture/?sequence=" + preview.sequence;
  const selected = await (await worker.dispatchFetch(selectedUrl)).json();
  assert.deepEqual(selected, preview);

  const command = {
    form: editable,
    publicationId: crypto.randomUUID(),
    definition: selected.definition,
  };
  assert.equal(await forms.getDefinitionPublication(command), null);
  const publication = await store.transaction(async ({ tx }) => {
    const author = forms.inTransaction(tx);

    // Hold the database transaction open only in this fixture to verify interleaving.
    patchField(draftB, "email", { required: true });
    await until(
      () => authorB.getStatus() === "synced",
      "The room should accept newer edits during publication.",
    );

    return author.publishDefinition(command);
  });

  const newer = await (await worker.dispatchFetch("http://fixture/")).json();
  assert.equal(findField(newer, "email").required, true);
  assert.deepEqual(await (await worker.dispatchFetch(selectedUrl)).json(), {
    kind: "changed",
    sequence: newer.sequence,
  });
  assert.deepEqual(publication.definition, selected.definition);
  assert.deepEqual((await forms.getPublishedForm("contact")).ref, publication.ref);
  assert.deepEqual(await forms.getDefinitionPublication(command), publication);
  assert.equal(
    await forms.getDefinitionPublication({ ...command, publicationId: crypto.randomUUID() }),
    null,
  );
  assert.deepEqual(await forms.publishDefinition(command), publication);
  await assert.rejects(forms.publishDefinition({ ...command, definition: newer.definition }), {
    code: "PUBLICATION_CONFLICT",
  });
  await assert.rejects(forms.publishDefinition({ ...command, previousAcceptance: "closed" }), {
    code: "PUBLICATION_CONFLICT",
  });
  assert.equal((await forms.listRevisions({ formId: editable.id })).items.length, 2);
  await assert.rejects(forms.updateDefinition({ form: editable, definition: newer.definition }), {
    code: "STALE_REVISION",
  });

  const finished = await collector.submit({
    submission: saved.submission,
    intent: "finalize",
    idempotencyKey: "finish-original-draft",
  });
  assert.equal(finished.status, "finalized");
  assert.deepEqual((await collector.getSubmission(finished.submission.id)).form, original.ref);
  console.log(
    "Published and recovered the reviewed room snapshot after newer edits, rejected changed commands, and finalized a draft pinned to the previous revision.",
  );
} finally {
  for (const connection of connections) connection.disconnect();
  docA.destroy();
  docB.destroy();
  try {
    if (installed) await pool.query("DROP SCHEMA forms CASCADE");
  } finally {
    await pool.end();
    await worker.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}
