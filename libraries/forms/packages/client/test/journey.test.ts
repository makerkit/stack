import { compileFormText, defineForm, evaluateProgress } from "@makerkit/forms-core";
import type { Answers, Definition } from "@makerkit/forms-core";
import { expect, it, vi } from "vite-plus/test";
import { createFormJourney, createFormSession } from "../src/index.ts";
import type { FormJourneyEvent, FormScreenOptions, PreviewResult } from "../src/index.ts";

const ref = { id: "form", revisionId: "revision" };
const definition = defineForm({
  formatVersion: 2,
  steps: [
    {
      id: "profile",
      fields: [
        { type: "text", id: "name", label: "Name", required: true },
        { type: "boolean", id: "business", label: "Business", required: true },
        {
          type: "text",
          id: "company",
          label: "Company",
          required: true,
          visibleWhen: { field: "business", equals: true },
        },
      ],
      branches: [{ when: { field: "business", equals: false }, to: "finish" }],
    },
    {
      id: "billing",
      fields: [
        { type: "email", id: "email", label: "Email", required: true },
        { type: "text", id: "city", label: "City" },
      ],
    },
    { id: "finish", fields: [], layout: [{ type: "heading", text: "Thank you, {{name}}" }] },
  ],
});
const transport = {
  async submit(): Promise<never> {
    throw new Error("Navigation must not write");
  },
};
function open(
  form: Definition = definition,
  answers: Answers = {},
  options: FormScreenOptions = {},
) {
  const publication = { ref, definition: form };
  const session = createFormSession({ initial: { form: ref, answers }, publication, transport });
  const journey = createFormJourney({ session, publication, evaluation: "local", ...options });
  return { journey, session, publication };
}

it("validates one question at a time, recomputes branches and never recalls stale hidden answers", async () => {
  const { session, journey } = open();
  const copy = compileFormText(definition, "{{name}} at {{company|home}}");
  if (!copy.ok) throw new Error();
  await journey.refresh();
  expect(journey.getSnapshot()).toMatchObject({ position: 1, current: { id: "name" } });
  expect(await journey.next()).toMatchObject({ kind: "blocked", issues: [{ path: ["name"] }] });
  session.setAnswer("name", "A");
  expect(journey.current()).toBeNull();
  await journey.next();
  expect(journey.current()?.id).toBe("business");
  session.setAnswer("business", true);
  await journey.next();
  expect(journey.getSnapshot()).toMatchObject({
    total: 6,
    current: { id: "company" },
    history: ["name", "business"],
  });
  session.setAnswer("company", "Hidden");
  await journey.next();
  session.setAnswer("email", "test@example.org");
  await journey.goTo("step:finish");
  expect(journey.recall(copy.value)).toBe("A at Hidden");
  await journey.goTo("business");
  session.setAnswer("business", false);
  expect(journey.recall(copy.value)).toBeNull();
  await journey.next();
  expect(journey.getSnapshot()).toMatchObject({
    position: 3,
    total: 3,
    history: ["name", "business"],
    route: ["name", "business", "step:finish"],
  });
  expect(journey.recall(copy.value)).toBe("A at home");
  expect((await journey.goTo("email")).kind).toBe("blocked");
  expect((await journey.next()).kind).toBe("end");
  expect(session.getSnapshot().submission).toBeNull();
  await journey.previous();
  expect(journey.current()?.id).toBe("business");
});

it("groups contact fields and refuses invalid forward jumps while allowing backtracking", async () => {
  const { session, journey } = open(
    definition,
    { business: true, name: "A" },
    { groups: [["email", "city"]] },
  );
  await journey.refresh();
  expect(await journey.goTo("step:finish")).toMatchObject({
    kind: "blocked",
    snapshot: { current: { id: "company" } },
  });
  session.setAnswer("company", "Team");
  await journey.next();
  expect(journey.current()?.fieldIds).toEqual(["email", "city"]);
  expect((await journey.next()).kind).toBe("blocked");
  await journey.previous();
  expect(journey.current()?.id).toBe("company");
  expect(() => open(definition, {}, { groups: [["business", "email"]] })).toThrow();
});

it("keeps backtracking history consistent when a previously valid answer becomes invalid", async () => {
  const { session, journey } = open(definition, { business: false, name: "A" });
  await journey.refresh();
  await journey.next();
  await journey.next();
  session.clearAnswer("name");
  expect(await journey.next()).toMatchObject({
    kind: "blocked",
    snapshot: { current: { id: "name" }, history: [] },
  });
  expect(await journey.previous()).toMatchObject({ kind: "blocked", reason: "first" });
});

it("checks a rule that reads a later answer on step exit", async () => {
  const survey = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "check",
        fields: [
          { id: "first", type: "text", label: "First" },
          { id: "second", type: "text", label: "Second" },
        ],
        checks: [
          {
            id: "confirm",
            fieldId: "first",
            assert: { field: "second", equals: "ok" },
            onUnresolved: "fail",
          },
        ],
      },
    ],
  });
  const { journey, session } = open(survey);
  await journey.refresh();
  expect(await journey.next()).toMatchObject({
    kind: "ready",
    snapshot: { current: { id: "second" } },
  });
  expect(await journey.next()).toMatchObject({ kind: "blocked", issues: [{ checkId: "confirm" }] });
  session.setAnswer("second", "ok");
  expect((await journey.next()).kind).toBe("end");
});

it("resumes a fresh journey on the first incomplete screen, including a grouped field", async () => {
  const { session, publication } = open(definition, { business: true, name: "A", company: "Firm" });
  const journey = createFormJourney({
    session,
    publication,
    evaluation: "local",
    startAt: "first-incomplete",
    groups: [["email", "city"]],
  });
  expect(await journey.refresh()).toMatchObject({
    snapshot: { current: { id: "email" }, position: 4, total: 5 },
  });
  await journey.previous();
  expect(journey.current()?.id).toBe("company");
});

it("shuffles visible questions and choices reproducibly without placing dependent fields first", async () => {
  const survey = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "a",
        fields: [
          { id: "parent", type: "boolean", label: "Question" },
          {
            id: "child",
            type: "text",
            label: "Follow-up",
            visibleWhen: { field: "parent", equals: true },
          },
          {
            id: "pick",
            type: "choice",
            label: "Choice",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
              { id: "c", label: "C" },
            ],
          },
          { id: "free", type: "text", label: "Free" },
        ],
      },
    ],
  });
  async function order(seed: string) {
    const { journey } = open(
      survey,
      { parent: true },
      { randomize: { seed, steps: ["a"], choices: ["pick"] } },
    );
    await journey.refresh();
    await journey.goTo("pick");
    const route = journey.getSnapshot()!.route;
    expect(route.indexOf("parent")).toBeLessThan(route.indexOf("child"));
    const node = journey.current()!.nodes[0]!;
    if (node.type !== "field") throw new Error();
    return [route.join("/"), node.options!.map((option) => option.id).join("/")];
  }
  expect(await order("stay")).toEqual(await order("stay"));
  const orders = await Promise.all(["a", "b", "c", "d", "e"].map(order));
  expect(new Set(orders.map(([route]) => route)).size).toBeGreaterThan(1);
  expect(new Set(orders.map(([, choices]) => choices)).size).toBeGreaterThan(1);
});

it("uses explicit visibility to measure question time and skips without reporting answers", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { journey, session } = open(definition, {
      business: true,
      name: "Private",
      company: "Acme",
      email: "private@example.test",
    });
    const events: FormJourneyEvent[] = [];
    journey.subscribeEvents((event) => {
      events.push(event);
    });
    journey.subscribeEvents(() => {
      throw new Error("Observer failed");
    });
    await journey.refresh();
    journey.recordView();
    journey.recordView();
    vi.advanceTimersByTime(500);
    await journey.goTo("city");
    journey.recordView();
    vi.advanceTimersByTime(50);
    await journey.next();
    await Promise.resolve();
    expect(events).toMatchObject([
      { type: "journey_started" },
      { type: "question_viewed", fieldId: "name" },
      { type: "question_answered", durationMs: 500 },
      { type: "question_viewed", fieldId: "city" },
      { type: "question_skipped", durationMs: 50 },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/Private|Acme|example.test/);
    session.markErased();
    expect(journey.getSnapshot()).toBeNull();
    expect((await journey.next()).kind).toBe("unavailable");
  } finally {
    vi.useRealTimers();
  }
});

it("ignores stale previews and leaves the route untouched when navigation is interrupted", async () => {
  const pending: ((result: PreviewResult) => void)[] = [];
  const session = createFormSession({
    initial: { form: ref },
    transport: { ...transport, preview: () => new Promise((resolve) => pending.push(resolve)) },
  });
  const journey = createFormJourney({ session, publication: { definition, ref } });
  const answer: PreviewResult = {
    kind: "ready",
    progress: {
      ...evaluateProgress(definition, {}, undefined, { includeStepIssues: true }),
      form: ref,
      canSave: true,
      draftIssues: [],
    },
  };
  const first = journey.refresh();
  const second = journey.refresh();
  pending[1]!(answer);
  expect((await second).kind).toBe("ready");
  pending[0]!(answer);
  expect((await first).kind).toBe("obsolete");
  const advance = journey.next();
  journey.leave();
  pending[2]!(answer);
  expect((await advance).kind).toBe("obsolete");
  expect(journey.getSnapshot()).toBeNull();
});

it("refuses cross-revision navigation and local evaluation of trusted context", () => {
  const { session, publication } = open();
  expect(() =>
    createFormJourney({
      session,
      publication: { ...publication, ref: { ...ref, revisionId: "other" } },
    }),
  ).toThrow();
  expect(() =>
    open({
      ...definition,
      context: [{ id: "account", type: "text", label: "Account", required: true }],
    }),
  ).toThrow();
});

it("lands on the replacement screen when an earlier answer changes the route", async () => {
  const { journey, session } = open(definition, { name: "A", business: true });
  await journey.refresh();
  await journey.next();
  await journey.next();
  session.setAnswer("business", false);
  expect(await journey.next()).toMatchObject({
    kind: "ready",
    snapshot: { current: { id: "step:finish" }, history: ["name", "business"] },
  });
  await journey.previous();
  expect(journey.current()?.id).toBe("business");
});

it("validates jump targets on the first call and finishes a route with no active questions", async () => {
  const { journey } = open(definition, { name: "A", business: false });
  expect(await journey.goTo("company")).toMatchObject({ kind: "blocked", reason: "unreachable" });
  const empty = open(
    defineForm({
      formatVersion: 2,
      steps: [{ id: "first", fields: [{ id: "answer", type: "text", label: "Answer" }] }],
    }),
  );
  const hidden = createFormJourney({
    publication: empty.publication,
    session: {
      getSnapshot: () => empty.session.getSnapshot(),
      async preview() {
        return {
          kind: "ready",
          progress: {
            ...evaluateProgress(empty.publication.definition, {}),
            steps: [],
            form: ref,
            canSave: true,
            draftIssues: [],
          },
        };
      },
    },
  });
  await hidden.refresh();
  expect(await hidden.next()).toMatchObject({ kind: "end", snapshot: { current: null, total: 0 } });
});

it("exposes a public ending and counts exits once per displayed visit", async () => {
  const { journey } = open(
    defineForm({
      formatVersion: 2,
      outcomes: [{ id: "done", label: "Thanks" }],
      defaultOutcome: "done",
      steps: [{ id: "details", fields: [{ id: "name", type: "text", label: "Optional name" }] }],
    }),
  );
  const events: FormJourneyEvent[] = [];
  journey.subscribeEvents((event) => {
    events.push(event);
  });
  await journey.refresh();
  journey.recordView();
  journey.leave();
  journey.leave();
  await journey.refresh();
  journey.recordView();
  expect(await journey.next()).toMatchObject({ kind: "end", snapshot: { outcomeId: "done" } });
  await Promise.resolve();
  expect(events.map((event) => event.type)).toEqual([
    "journey_started",
    "question_viewed",
    "question_left",
    "journey_exited",
    "journey_started",
    "question_viewed",
    "question_skipped",
  ]);
});
