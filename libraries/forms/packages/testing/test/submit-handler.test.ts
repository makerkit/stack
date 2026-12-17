import { defineForm, questions, surveyFields } from "@makerkit/forms";
import {
  createFetchFormTransport,
  createFetchCollectorClient,
  createFormJourney,
  createFormSession,
  startFormAutosave,
} from "@makerkit/forms-client";
import { createSubmitHandler, createCollectorHandlers } from "@makerkit/forms/http";
import type { SubmitContext, SubmitResponseBody } from "@makerkit/forms/http";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";
import { createTestForms } from "../src/index.ts";
import type { TestForms } from "../src/index.ts";

const contact = defineForm({
  formatVersion: 1,
  fields: [{ id: "name", label: "Name", type: "text", required: true }],
});

let testForms: TestForms;
let form: { readonly id: string; readonly revisionId: string };

beforeAll(async () => {
  testForms = await createTestForms({ customFields: surveyFields });
  const tenant = testForms.forms.forTenant("org_1");
  const created = await tenant.createForm({ key: "contact", definition: contact });
  form = (await tenant.publish({ form: created })).ref;
});

afterAll(async () => {
  await testForms.close();
});

const respondent: SubmitContext = { tenantId: "org_1", collectorId: "respondent" };

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://forms.test/api/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function handler(options: Partial<Parameters<typeof createSubmitHandler>[0]> = {}) {
  return createSubmitHandler({
    forms: testForms.forms,
    resolveContext: () => respondent,
    ...options,
  });
}

it("commits a submission for the authenticated collector and replays it", async () => {
  const submit = handler();
  const body = { form, answers: { name: "Ada" }, intent: "finalize", idempotencyKey: "http-1" };

  const first = await submit(post(body));
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const committed = (await first.json()) as SubmitResponseBody & { kind: "committed" };
  expect(committed).toMatchObject({
    kind: "committed",
    receipt: { status: "finalized", replayed: false },
  });

  const replay = await (await submit(post(body))).json();
  expect(replay).toEqual({ kind: "committed", receipt: { ...committed.receipt, replayed: true } });
});

it("answers 422 with issues when the answers are refused", async () => {
  const response = await handler()(
    post({ form, answers: {}, intent: "finalize", idempotencyKey: "http-2" }),
  );

  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({
    kind: "rejected",
    problem: { code: "INVALID_ANSWERS", issues: [{ code: "required", path: ["name"] }] },
  });
});

it("answers 404 when the form belongs to another tenant", async () => {
  const response = await handler({ resolveContext: () => ({ ...respondent, tenantId: "org_2" }) })(
    post({ form, answers: { name: "Ada" }, intent: "finalize", idempotencyKey: "http-3" }),
  );

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ kind: "rejected", problem: { code: "NOT_FOUND" } });
});

async function problemOf(response: Response) {
  expect(response.headers.get("content-type")).toMatch(/^application\/json/);
  return ((await response.json()) as SubmitResponseBody & { kind: "rejected" }).problem;
}

it("refuses malformed requests before reaching the service with JSON problem codes", async () => {
  const resolveContext = vi.fn(() => respondent);
  const submit = handler({ resolveContext, maxBodyBytes: 64 });

  const wrongMethod = await submit(new Request("https://forms.test/api/submit"));
  expect(wrongMethod.status).toBe(405);
  expect(wrongMethod.headers.get("allow")).toBe("POST");
  expect(await problemOf(wrongMethod)).toEqual({ code: "METHOD_NOT_ALLOWED" });

  const wrongType = await submit(post("{}", { "Content-Type": "text/plain" }));
  expect(wrongType.status).toBe(415);
  expect(await problemOf(wrongType)).toEqual({ code: "UNSUPPORTED_MEDIA_TYPE" });
  expect(resolveContext).not.toHaveBeenCalled();

  const tooLarge = await submit(post("x".repeat(65)));
  expect(tooLarge.status).toBe(413);
  expect(await problemOf(tooLarge)).toEqual({ code: "PAYLOAD_TOO_LARGE" });

  const badJson = await submit(post("{"));
  expect(badJson.status).toBe(400);
  expect(await badJson.json()).toEqual({ kind: "rejected", problem: { code: "INVALID_REQUEST" } });
  expect((await handler()(post({ form }))).status).toBe(400);
});

it("answers 401 UNAUTHENTICATED without context and passes a thrown Response through", async () => {
  const unauthenticated = await handler({ resolveContext: () => null })(post({}));
  expect(unauthenticated.status).toBe(401);
  expect(await problemOf(unauthenticated)).toEqual({ code: "UNAUTHENTICATED" });

  const forbidden = new Response(null, { status: 403 });
  const response = await handler({
    resolveContext: () => {
      throw forbidden;
    },
  })(post({}));
  expect(response).toBe(forbidden);
});

it("lets the forms-client transport settle a handler refusal instead of staying uncertain", async () => {
  const submit = handler({ resolveContext: () => null });
  const session = createFormSession({
    initial: { form },
    transport: createFetchFormTransport({
      submitUrl: "https://forms.test/api/submit",
      fetch: async (url, init) => submit(new Request(url as string, init)),
    }),
  });

  session.setAnswer("name", "Ada");
  await expect(session.save()).resolves.toEqual({
    kind: "rejected",
    problem: { code: "UNAUTHENTICATED" },
  });
  expect(session.getSnapshot().status).toBe("editing");
});

it("keeps an uncertain finalize pending when its retry is refused before Forms sees it", async () => {
  const collector: SubmitContext = { tenantId: "org_1", collectorId: "retry-refused" };
  const gates = [
    "signed_out",
    "forbidden",
    "truncated",
    "invalid_answers",
    "rate_limited",
  ] as const;
  let gate: (typeof gates)[number] | "open" = "open";
  let dropResponse = true;
  const submit = handler({
    resolveContext: () => {
      if (gate === "signed_out") return null;
      if (gate === "forbidden") throw new Response("Forbidden", { status: 403 });
      return collector;
    },
  });
  const keys: string[] = [];
  const session = createFormSession({
    initial: { form },
    transport: createFetchFormTransport({
      submitUrl: "https://forms.test/api/submit",
      fetch: async (url, init) => {
        const body = JSON.parse(init?.body as string) as { idempotencyKey: string };
        keys.push(body.idempotencyKey);
        if (gate === "truncated") return submit(post("{"));
        if (gate === "invalid_answers") {
          return submit(post({ ...body, answers: { name: { invalid: true } } }));
        }
        if (gate === "rate_limited") return new Response("<html>Slow down</html>", { status: 429 });
        const response = await submit(new Request(url as string, init));
        if (dropResponse) {
          dropResponse = false;
          throw new TypeError("network lost after commit");
        }
        return response;
      },
    }),
  });

  session.setAnswer("name", "Ada");
  expect(await session.finalize()).toEqual({ kind: "uncertain" });
  for (const refusal of gates) {
    gate = refusal;
    expect(await session.retry()).toEqual({ kind: "uncertain" });
    expect(session.getSnapshot().status).toBe("uncertain");
    if (refusal === "invalid_answers") {
      expect(session.getSnapshot().problem).toMatchObject({
        code: "INVALID_REQUEST",
        issues: [{ code: "invalid", path: ["name"] }],
      });
    }
    // A new submit must not mint a fresh key while the first attempt may have committed.
    expect(await session.finalize()).toEqual({ kind: "blocked", reason: "requires_retry" });
  }
  expect(session.getSnapshot().problem).toEqual({ code: "REQUEST_REJECTED" });

  gate = "open";
  expect(await session.retry()).toMatchObject({
    kind: "committed",
    receipt: { status: "finalized", replayed: true },
  });
  expect(new Set(keys).size).toBe(1);
  const { rows } = await testForms.executor.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM forms.submission WHERE collector_id = $1 AND status = 'finalized'",
    [collector.collectorId],
  );
  expect(rows[0]?.n).toBe(1);
});

it("pins initial context across saves and finalization of the same draft", async () => {
  const tenant = testForms.forms.forTenant("org_1");
  const definition = defineForm({
    formatVersion: 2,
    context: [{ id: "business", type: "boolean", label: "Business", required: true }],
    steps: [{ id: "one", fields: [{ id: "name", label: "Name", type: "text", required: true }] }],
  });
  const created = await tenant.createForm({ key: "pin-context", definition });
  const published = (await tenant.publish({ form: created })).ref;
  let business = true;
  const submit = handler({
    resolveContext: () => ({
      ...respondent,
      collectorId: "pin-context",
      start: { context: { business } },
    }),
  });
  const session = createFormSession({
    initial: { form: published },
    transport: createFetchFormTransport({
      submitUrl: "https://forms.test/api/submit",
      fetch: (url, init) => submit(new Request(url as string, init)),
    }),
  });

  session.setAnswer("name", "Ada");
  expect((await session.save()).kind).toBe("committed");
  business = false;
  session.setAnswer("name", "Grace");
  expect((await session.save()).kind).toBe("committed");
  expect(await session.finalize()).toMatchObject({
    kind: "committed",
    receipt: { status: "finalized" },
  });

  const { rows } = await testForms.executor.query(
    "SELECT answers, context FROM forms.submission WHERE collector_id = $1",
    ["pin-context"],
  );
  expect(rows).toEqual([{ answers: { name: "Grace" }, context: { business: true } }]);
});

it("keeps a finalize pending when its retry meets the commit under a re-derived context", async () => {
  const conditional = defineForm({
    formatVersion: 2,
    context: [{ id: "business", type: "boolean", label: "Business", required: true }],
    steps: [{ id: "one", fields: [{ id: "name", label: "Name", type: "text", required: true }] }],
  });
  const tenant = testForms.forms.forTenant("org_1");
  const created = await tenant.createForm({ key: "conditional", definition: conditional });
  const published = (await tenant.publish({ form: created })).ref;
  let business: boolean | number = false;
  let dropResponse = true;
  const submit = handler({
    resolveContext: () => ({
      tenantId: "org_1",
      collectorId: "context-changed",
      start: { context: { business } },
    }),
  });
  const session = createFormSession({
    initial: { form: published },
    transport: createFetchFormTransport({
      submitUrl: "https://forms.test/api/submit",
      fetch: async (url, init) => {
        const response = await submit(new Request(url as string, init));
        if (dropResponse) {
          dropResponse = false;
          throw new TypeError("network lost after commit");
        }
        return response;
      },
    }),
  });

  session.setAnswer("name", "Ada");
  expect(await session.finalize()).toEqual({ kind: "uncertain" });
  // Invalid server-derived values fail before the receipt lookup.
  business = Number.NaN;
  expect(await session.retry()).toEqual({ kind: "uncertain" });
  expect(session.getSnapshot().problem).toMatchObject({ code: "INVALID_CONTEXT" });

  // The account changed between attempts, so the retry no longer matches the stored request.
  business = true;
  expect(await session.retry()).toEqual({ kind: "uncertain" });
  expect(session.getSnapshot().problem).toEqual({ code: "IDEMPOTENCY_CONFLICT" });
  expect(await session.finalize()).toEqual({ kind: "blocked", reason: "requires_retry" });

  const reference = session.abandon();
  expect(reference).toMatchObject({ intent: "finalize" });
  const receipt = await tenant
    .forCollector("context-changed")
    .getSubmissionReceipt(reference as NonNullable<typeof reference>);
  expect(receipt).toMatchObject({ status: "finalized" });
  const { rows } = await testForms.executor.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM forms.submission WHERE collector_id = $1 AND status = 'finalized'",
    ["context-changed"],
  );
  expect(rows[0]?.n).toBe(1);
});

/** A transport to the real handler that loses the first response after the commit. */
function lossyTransport(collectorId: string) {
  let dropResponse = true;
  const submit = handler({ resolveContext: () => ({ tenantId: "org_1", collectorId }) });
  return createFetchFormTransport({
    submitUrl: "https://forms.test/api/submit",
    fetch: async (url, init) => {
      const response = await submit(new Request(url as string, init));
      if (dropResponse) {
        dropResponse = false;
        throw new TypeError("network lost after commit");
      }
      return response;
    },
  });
}

async function submissionsOf(collectorId: string): Promise<number> {
  const { rows } = await testForms.executor.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM forms.submission WHERE collector_id = $1",
    [collectorId],
  );
  return rows[0]?.n ?? 0;
}

it("never stores answers again once the retried write's submission was erased", async () => {
  const session = createFormSession({ initial: { form }, transport: lossyTransport("erased") });
  session.setAnswer("name", "Ada");
  expect(await session.save()).toEqual({ kind: "uncertain" });
  const tenant = testForms.forms.forTenant("org_1");
  const { rows } = await testForms.executor.query<{ id: string }>(
    "SELECT id::text FROM forms.submission WHERE collector_id = 'erased'",
    [],
  );
  await tenant.eraseSubmission(rows[0]?.id ?? "");

  expect(await session.retry()).toEqual({
    kind: "rejected",
    problem: { code: "SUBMISSION_ERASED" },
  });
  expect(session.getSnapshot()).toMatchObject({ status: "erased", answers: {} });
  expect(session.abandon()).toBeNull();
  expect(await session.save()).toEqual({ kind: "blocked", reason: "erased" });
  expect(await submissionsOf("erased")).toBe(0);
});

it("settles an abandoned write as erased when the receipt lookup finds it erased", async () => {
  const session = createFormSession({ initial: { form }, transport: lossyTransport("gone") });
  session.setAnswer("name", "Ada");
  expect(await session.save()).toEqual({ kind: "uncertain" });
  const tenant = testForms.forms.forTenant("org_1");
  const { rows } = await testForms.executor.query<{ id: string }>(
    "SELECT id::text FROM forms.submission WHERE collector_id = 'gone'",
    [],
  );
  await tenant.eraseSubmission(rows[0]?.id ?? "");

  const reference = session.abandon();
  const receipt = await tenant
    .forCollector("gone")
    .getSubmissionReceipt(reference as NonNullable<typeof reference>);
  expect(receipt).toEqual({ status: "erased" });
  expect(session.reconcile(receipt)).toEqual({ kind: "reconciled" });
  expect(session.getSnapshot()).toMatchObject({ status: "erased", answers: {} });
  expect(await session.save()).toEqual({ kind: "blocked", reason: "erased" });
  expect(await submissionsOf("gone")).toBe(0);
});

it("keeps edits closed while an abandoned finalize is reconciled and shows what it stored", async () => {
  const session = createFormSession({ initial: { form }, transport: lossyTransport("fin") });
  session.setAnswer("name", "Ada");
  expect(await session.finalize()).toEqual({ kind: "uncertain" });
  const reference = session.abandon();
  expect(() => session.setAnswer("name", "Grace")).toThrow(
    expect.objectContaining({ code: "SUBMISSION_FINALIZED" }),
  );
  const receipt = await testForms.forms
    .forTenant("org_1")
    .forCollector("fin")
    .getSubmissionReceipt(reference as NonNullable<typeof reference>);
  expect(session.reconcile(receipt)).toEqual({ kind: "reconciled" });
  const { rows } = await testForms.executor.query<{ answers: unknown }>(
    "SELECT answers FROM forms.submission WHERE collector_id = 'fin'",
    [],
  );
  expect(rows).toEqual([{ answers: { name: "Ada" } }]);
  expect(session.getSnapshot()).toMatchObject({
    status: "finalized",
    dirty: false,
    answers: { name: "Ada" },
  });
});

it("keeps autosave paused through the receipt lookup until the abandoned write is reconciled", async () => {
  const session = createFormSession({ initial: { form }, transport: lossyTransport("abandoned") });
  const autosave = startFormAutosave(session, { delayMs: 0 });
  try {
    session.setAnswer("name", "Ada");
    await vi.waitFor(() => expect(session.getSnapshot().status).toBe("uncertain"));
    const reference = session.abandon();
    // The respondent keeps typing while the app looks the receipt up.
    session.setAnswer("name", "Ada Lovelace");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await submissionsOf("abandoned")).toBe(1);

    const receipt = await testForms.forms
      .forTenant("org_1")
      .forCollector("abandoned")
      .getSubmissionReceipt(reference as NonNullable<typeof reference>);
    expect(receipt).toMatchObject({ status: "draft" });
    expect(session.reconcile(receipt)).toEqual({ kind: "reconciled" });
    await vi.waitFor(() => expect(session.getSnapshot().dirty).toBe(false));
    expect(await submissionsOf("abandoned")).toBe(1);
  } finally {
    autosave.stop();
  }
});

it("settles a retried write to an erased existing draft as erased", async () => {
  const drop = { next: false };
  const submit = handler({
    resolveContext: () => ({ tenantId: "org_1", collectorId: "erased-draft" }),
  });
  const session = createFormSession({
    initial: { form },
    transport: createFetchFormTransport({
      submitUrl: "https://forms.test/api/submit",
      fetch: async (url, init) => {
        const response = await submit(new Request(url as string, init));
        if (drop.next) {
          drop.next = false;
          throw new TypeError("network lost after commit");
        }
        return response;
      },
    }),
  });
  session.setAnswer("name", "Ada");
  expect((await session.save()).kind).toBe("committed");
  drop.next = true;
  session.setAnswer("name", "Ada Lovelace");
  expect(await session.save()).toEqual({ kind: "uncertain" });
  const id = session.getSnapshot().submission?.id ?? "";
  await testForms.forms.forTenant("org_1").eraseSubmission(id);

  expect(await session.retry()).toEqual({
    kind: "rejected",
    problem: { code: "SUBMISSION_ERASED" },
  });
  expect(session.getSnapshot()).toMatchObject({ status: "erased", answers: {} });
  expect(await submissionsOf("erased-draft")).toBe(0);
});

it("hides server faults behind a 500 and reports them to onError", async () => {
  const onError = vi.fn();
  const fault = new Error("database password is hunter2");
  const response = await handler({
    onError,
    submit: () => Promise.reject(fault),
  })(post({ form, answers: { name: "Ada" }, intent: "finalize", idempotencyKey: "http-4" }));

  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain("hunter2");
  expect(onError).toHaveBeenCalledWith(fault);
});

it.each([0, -1, NaN, 1.5, Infinity])(
  "rejects an invalid byte budget %s at setup",
  (maxBodyBytes) => {
    expect(() => handler({ maxBodyBytes })).toThrow(TypeError);
  },
);

it("round trips the scoped collector protocol through Fetch, including erasure", async () => {
  const handlers = createCollectorHandlers({
    forms: testForms.forms,
    resolveContext: () => ({ ...respondent, collectorId: "sdk" }),
    authorize: (_scope, op, body) => op !== "view" || (body as { id: string }).id !== "denied",
  });
  const client = collectorClient(handlers);
  expect(await client.publication({ key: "contact" })).toMatchObject({
    kind: "ok",
    value: { ref: form },
  });
  expect(await client.publication(form)).toMatchObject({ kind: "ok", value: { ref: form } });
  const initial = { form, answers: { name: "Ada" } };
  expect(await client.preview(initial)).toMatchObject({ kind: "ready" });
  const idempotencyKey = "sdk-1";
  const saved = await client.submit({ ...initial, idempotencyKey, intent: "save" });
  if (saved.kind !== "committed") throw new Error("Expected a draft");
  const { submission } = saved.receipt;
  expect(await client.view({ id: submission.id })).toMatchObject({
    value: { submission: { answers: initial.answers } },
  });
  expect(await client.history({ formId: form.id })).toMatchObject({
    value: { items: [{ status: "draft" }] },
  });
  const reference = { form, idempotencyKey, intent: "save" } as const;
  expect(await client.receipt(reference)).toMatchObject({ value: { submission } });
  expect(await client.previewFinalization({ submission })).toMatchObject({
    value: { answers: initial.answers },
  });
  expect(await client.discard(submission)).toEqual({ kind: "ok", value: { discarded: true } });
  expect(await client.receipt({ form, idempotencyKey })).toEqual({
    kind: "ok",
    value: { status: "erased" },
  });
  expect(await client.view({ id: "denied" })).toMatchObject({
    kind: "rejected",
    problem: { code: "FORBIDDEN" },
  });
  expect((await handlers.view(post({ id: submission.id, tenantId: "org_2" }))).status).toBe(400);
  expect((await handlers.receipt(post({ form: null }))).status).toBe(400);
});

function collectorClient(handlers: ReturnType<typeof createCollectorHandlers>) {
  return createFetchCollectorClient({
    url: (operation) => "https://forms.test/" + operation,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const op = new URL(request.url).pathname.slice(1) as keyof typeof handlers;
      return handlers[op](request);
    },
  });
}

it("saves partial survey questions through Fetch but requires complete answers for submission", async () => {
  const tenant = testForms.forms.forTenant(respondent.tenantId);
  const options = [
    { id: "cost", label: "Cost" },
    { id: "speed", label: "Speed" },
  ];
  const definition = defineForm({
    formatVersion: 2,
    context: [{ id: "internal", label: "Internal", type: "boolean", required: true }],
    steps: [
      {
        id: "survey",
        fields: [
          {
            id: "team",
            type: "text",
            label: "Team",
            required: true,
            visibleWhen: { source: "context", field: "internal", equals: true },
          },
          questions.ranking({ id: "rank", label: "Priorities", required: true }, { options }),
          questions.matrix(
            { id: "ratings", label: "Rate each", required: true },
            {
              rows: options,
              columns: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ),
          questions.consent({ id: "terms", label: "I agree" }),
        ],
      },
    ],
  });
  const created = await tenant.createForm({ key: "priorities", definition });
  const published = await tenant.publish({ form: created });
  const transport = collectorClient(
    createCollectorHandlers({
      forms: testForms.forms,
      resolveContext: () => ({
        ...respondent,
        collectorId: "survey",
        start: { context: { internal: false } },
      }),
    }),
  );
  const result = await transport.publication(published.ref);
  if (result.kind !== "ok" || !result.value) throw new Error("Expected published survey");
  const publication = result.value;
  const session = createFormSession({ publication, transport, initial: { form: publication.ref } });
  const journey = createFormJourney({ publication, session });
  expect(await journey.refresh()).toMatchObject({
    kind: "ready",
    snapshot: { route: ["rank", "ratings", "terms"] },
  });

  session.setAnswer("rank", { type: "custom", value: ["speed"] });
  session.setAnswer("ratings", { type: "custom", value: { speed: "high" } });
  session.setAnswer("terms", true);
  const draft = await session.save();
  if (draft.kind !== "committed") throw new Error("Expected saved draft");
  expect(await transport.view({ id: draft.receipt.submission.id })).toMatchObject({
    value: { submission: { status: "draft", answers: session.getSnapshot().answers } },
  });
  expect(await journey.next()).toMatchObject({
    kind: "blocked",
    issues: [{ path: ["rank"], reason: "incomplete" }],
  });
  expect(await session.finalize()).toMatchObject({
    kind: "rejected",
    problem: { code: "INVALID_ANSWERS" },
  });

  const rank = { type: "custom", value: ["speed", "cost"] } as const;
  const ratings = { type: "custom", value: { cost: "low", speed: "high" } } as const;
  session.setAnswer("rank", rank);
  expect(await journey.next()).toMatchObject({
    kind: "ready",
    snapshot: { current: { id: "ratings" } },
  });
  expect(await journey.next()).toMatchObject({
    kind: "blocked",
    issues: [{ path: ["ratings"], reason: "incomplete" }],
  });
  session.setAnswer("ratings", ratings);
  await journey.next();
  expect((await journey.next()).kind).toBe("end");
  expect(await session.finalize()).toMatchObject({
    kind: "committed",
    receipt: { status: "finalized" },
  });
  expect(await transport.view({ id: draft.receipt.submission.id })).toMatchObject({
    value: { submission: { status: "finalized", answers: { rank, ratings, terms: true } } },
  });
});

it("pins the catalog, scopes pages to the parent and rejects stale selections through Fetch", async () => {
  const tenant = testForms.forms.forTenant("org_1");
  const rows = [
    { id: "sfo", label: "San Francisco", parameters: { country: "us" } },
    { id: "sjc", label: "San Jose", parameters: { country: "us" } },
    { id: "tpe", label: "Taipei", parameters: { country: "tw" } },
  ];
  const ref = await tenant.library.publish({
    key: "cities",
    expectedVersion: 0,
    entry: { kind: "lookup", rows },
  });
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "route",
        checkpoint: true,
        fields: [
          {
            type: "choice",
            id: "origin",
            label: "Origin",
            options: [
              { id: "us", label: "US" },
              { id: "tw", label: "Taiwan" },
            ],
          },
          {
            type: "multi_lookup",
            id: "stops",
            label: "Stops",
            required: true,
            source: { id: ref.key, version: ref.version, snapshot: true },
            bindings: [{ field: "origin", parameter: "country" }],
          },
        ],
      },
    ],
  });
  const other = testForms.forms.forTenant("other");
  const missing = await other.createForm({ key: "route", definition });
  await expect(other.publish({ form: missing })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const created = await tenant.createForm({ key: "route", definition });
  const publication = await tenant.publish({ form: created });
  await tenant.library.publish({
    key: "cities",
    expectedVersion: 1,
    entry: { kind: "lookup", rows: rows.slice(2) },
  });
  const transport = collectorClient(
    createCollectorHandlers({ forms: testForms.forms, resolveContext: () => respondent }),
  );
  const session = createFormSession({ publication, transport, initial: { form: publication.ref } });
  const search = { path: ["stops"], query: "SAN", limit: 1 };
  expect(await session.searchLookup(search)).toMatchObject({ kind: "rejected" });
  session.setAnswer("origin", "us");
  const first = await session.searchLookup(search);
  if (first.kind !== "ok" || !first.value.nextCursor) throw new Error("Missing next page");
  expect(first.value.options).toEqual([{ id: "sfo", label: "San Francisco" }]);
  const next = { ...search, cursor: first.value.nextCursor };
  expect(await session.searchLookup(next)).toEqual({
    kind: "ok",
    value: { options: [{ id: "sjc", label: "San Jose" }] },
  });
  session.setAnswer("stops", ["sfo", "sjc"]);
  expect(await session.preview()).toMatchObject({ kind: "ready", progress: { complete: true } });
  session.setAnswer("origin", "tw");
  expect(await session.searchLookup(next)).toMatchObject({
    kind: "rejected",
    problem: { code: "INVALID_REQUEST" },
  });
  expect(await session.preview()).toMatchObject({
    kind: "ready",
    progress: {
      complete: false,
      canSave: true,
      steps: [{ complete: false, issues: [{ path: ["stops"], code: "invalid_lookup" }] }],
    },
  });
  const draft = await session.save();
  if (draft.kind !== "committed") throw new Error("Expected an editable draft");
  const submission = draft.receipt.submission;
  const invalid = { kind: "rejected", problem: { code: "INVALID_ANSWERS" } };
  expect(await transport.previewFinalization({ submission, changes: {} })).toMatchObject(invalid);
  expect(await session.captureCheckpoint("route")).toMatchObject(invalid);
  expect(await session.finalize()).toMatchObject(invalid);
  expect(await transport.view({ id: submission.id })).toMatchObject({
    value: { submission: { ref: submission }, progress: { complete: false } },
  });
  expect(await session.searchLookup({ path: ["stops"], query: "" })).toEqual({
    kind: "ok",
    value: { options: [{ id: "tpe", label: "Taipei" }] },
  });
  session.setAnswer("stops", ["tpe"]);
  expect(await session.captureCheckpoint("route")).toMatchObject({ kind: "committed" });
  expect(await session.finalize()).toMatchObject({ kind: "committed" });
});

it("checks snapshot shapes at publication and refuses searches through stale ancestors", async () => {
  const tenant = testForms.forms.forTenant("cascade");
  const rows = [{ id: "ny", label: "New York", parameters: { country: "us" } }];
  const publish = (items: typeof rows) =>
    tenant.library.publish({
      key: "places",
      expectedVersion: 0,
      entry: { kind: "lookup", rows: items },
    });
  await expect(publish([...rows, ...rows])).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await publish(rows);
  await tenant.library.publish({
    key: "venues",
    expectedVersion: 0,
    entry: { kind: "lookup", rows: [{ id: "abc", label: "Venue", parameters: { city: "ny" } }] },
  });
  const definition = (parameter: string) =>
    defineForm({
      formatVersion: 2,
      steps: [
        {
          id: "location",
          fields: [
            {
              type: "choice",
              id: "country",
              label: "Country",
              options: [
                { id: "us", label: "US" },
                { id: "tw", label: "Taiwan" },
              ],
            },
            {
              type: "lookup",
              id: "city",
              label: "City",
              source: { id: "places", version: 1, snapshot: true },
              bindings: [{ field: "country", parameter }],
            },
            {
              type: "lookup",
              id: "venue",
              label: "Venue",
              source: { id: "venues", version: 1, snapshot: true },
              bindings: [{ field: "city", parameter: "city" }],
            },
          ],
        },
      ],
    });
  const wrong = await tenant.createForm({ key: "wrong", definition: definition("region") });
  await expect(tenant.publish({ form: wrong })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const created = await tenant.createForm({ key: "right", definition: definition("country") });
  const { ref } = await tenant.publish({ form: created });
  const search = (country: string) =>
    tenant.forCollector("guest").searchLookup({
      target: { form: ref, answers: { country, city: "ny" } },
      path: ["venue"],
      query: "",
    });
  await expect(search("tw")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(search("us")).resolves.toEqual({ options: [{ id: "abc", label: "Venue" }] });
});
