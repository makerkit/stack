import { expect, it, vi } from "vite-plus/test";
import { createFetchFormTransport, createFormSession } from "../src/index.ts";

it("keeps the command retryable when a server error carries a rejection body", async () => {
  const rejection = { kind: "rejected", problem: { code: "INVALID_ANSWERS" } };
  const fetchRequest = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(rejection, { status: 503 }))
    .mockResolvedValueOnce(Response.json(rejection, { status: 422 }));

  const session = createFormSession({
    initial: { form: { id: "form", revisionId: "revision" } },
    transport: createFetchFormTransport({ submitUrl: "/submit", fetch: fetchRequest }),
    requestId: () => "one-command",
  });

  session.setAnswer("email", "respondent@example.test");

  await expect(session.save()).resolves.toEqual({ kind: "uncertain" });
  await expect(session.retry()).resolves.toEqual(rejection);

  expect(fetchRequest.mock.calls[0]?.[1]?.body).toEqual(fetchRequest.mock.calls[1]?.[1]?.body);
  expect(fetchRequest).toHaveBeenCalledWith(
    "/submit",
    expect.objectContaining({ method: "POST", redirect: "error" }),
  );
});

it.each([
  [
    "an unrecognized code",
    409,
    Response.json({ kind: "rejected", problem: { code: "NEW" } }, { status: 409 }),
    "REQUEST_REJECTED",
  ],
  [
    "malformed issues",
    422,
    Response.json(
      {
        kind: "rejected",
        problem: { code: "INVALID_ANSWERS", issues: [{ code: "required", path: null }] },
      },
      { status: 422 },
    ),
    "REQUEST_REJECTED",
  ],
  ["an empty 401", 401, new Response(null, { status: 401 }), "UNAUTHENTICATED"],
  ["an empty 405", 405, new Response(null, { status: 405 }), "METHOD_NOT_ALLOWED"],
  [
    "a proxy's HTML 413",
    413,
    new Response("<h1>Too large</h1>", { status: 413, headers: { "Content-Type": "text/html" } }),
    "PAYLOAD_TOO_LARGE",
  ],
  ["an empty 415", 415, new Response(null, { status: 415 }), "UNSUPPORTED_MEDIA_TYPE"],
  ["a plain-text 429", 429, new Response("slow down", { status: 429 }), "REQUEST_REJECTED"],
] as const)(
  "settles a 4xx with %s as a definitive rejection instead of uncertain",
  async (_label, _status, response, code) => {
    const fetchRequest = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
    const session = createFormSession({
      initial: { form: { id: "form", revisionId: "revision" } },
      transport: createFetchFormTransport({ submitUrl: "/submit", fetch: fetchRequest }),
      requestId: () => "one-command",
    });

    session.setAnswer("email", "respondent@example.test");
    await expect(session.save()).resolves.toEqual({ kind: "rejected", problem: { code } });
    expect(session.getSnapshot()).toMatchObject({ status: "editing", problem: { code } });
    await expect(session.retry()).resolves.toEqual({ kind: "blocked", reason: "nothing_to_retry" });
    expect(fetchRequest).toHaveBeenCalledTimes(1);
  },
);

it("passes the handler's JSON refusal codes through", async () => {
  const rejection = { kind: "rejected", problem: { code: "UNAUTHENTICATED" } };
  const session = createFormSession({
    initial: { form: { id: "form", revisionId: "revision" } },
    transport: createFetchFormTransport({
      submitUrl: "/submit",
      fetch: async () => Response.json(rejection, { status: 401 }),
    }),
  });

  await expect(session.save()).resolves.toEqual(rejection);
});

it.each([
  ["an empty 502", new Response(null, { status: 502 })],
  ["an HTML 503", new Response("<h1>Unavailable</h1>", { status: 503 })],
])("keeps the command retryable after %s", async (_label, response) => {
  const fetchRequest = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
  const session = createFormSession({
    initial: { form: { id: "form", revisionId: "revision" } },
    transport: createFetchFormTransport({ submitUrl: "/submit", fetch: fetchRequest }),
  });

  await expect(session.save()).resolves.toEqual({ kind: "uncertain" });
  expect(session.getSnapshot().status).toBe("uncertain");
});

it("retries the same command after fetch times out even when fetch ignores abort", async () => {
  vi.useFakeTimers();
  try {
    const receipt = { submission: { id: "draft", version: 1 }, status: "draft", replayed: true };
    const committed = { kind: "committed", receipt };
    const fetchRequest = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(Response.json(committed));
    const session = createFormSession({
      initial: { form: { id: "form", revisionId: "revision" } },
      transport: createFetchFormTransport({
        submitUrl: "/submit",
        timeoutMs: 50,
        fetch: fetchRequest,
      }),
      requestId: () => "one-command",
    });

    session.setAnswer("name", "Before timeout");
    const result = session.save();
    await vi.advanceTimersByTimeAsync(50);
    await expect(result).resolves.toEqual({ kind: "uncertain" });

    session.setAnswer("name", "After timeout");
    await expect(session.retry()).resolves.toEqual(committed);

    const first = fetchRequest.mock.calls[0]?.[1];
    const retry = fetchRequest.mock.calls[1]?.[1];
    expect(first?.signal?.aborted).toBe(true);
    expect(retry?.signal?.aborted).toBe(false);
    expect(retry?.body).toEqual(first?.body);
    expect(typeof retry?.body).toBe("string");
    expect(vi.getTimerCount()).toBe(0);
    expect(session.getSnapshot().answers.name).toBe("After timeout");
  } finally {
    vi.useRealTimers();
  }
});

it("times out a preview whose headers arrived but whose body is still streaming", async () => {
  vi.useFakeTimers();
  try {
    const response = new Response(new ReadableStream());
    const fetchRequest = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
    const session = createFormSession({
      initial: { form: { id: "form", revisionId: "revision" } },
      transport: createFetchFormTransport({
        submitUrl: "/submit",
        previewUrl: "/preview",
        timeoutMs: 50,
        fetch: fetchRequest,
      }),
    });

    const result = session.preview();
    await vi.advanceTimersByTimeAsync(50);
    await expect(result).resolves.toEqual({ kind: "unavailable", reason: "transport" });
    expect(fetchRequest.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(session.getSnapshot().progress).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["invalid step", { steps: [null] }],
  ["invalid repeat row", { steps: [stepWithInvalidRepeatRow()] }],
  ["invalid draft issues", { draftIssues: null }],
  ["invalid calculation", { calculations: { total: "10" } }],
])("discards a malformed preview with an %s", async (_label, changes) => {
  const form = { id: "form", revisionId: "revision" };
  const progress = {
    form,
    complete: true,
    canSave: true,
    draftIssues: [],
    steps: [
      {
        id: "contacts",
        complete: true,
        fieldIds: ["people"],
        requiredFieldIds: [],
        repeatItems: [
          {
            path: ["people", "row-1"],
            fieldIds: ["role"],
            requiredFieldIds: ["role"],
            availableOptionIds: { role: ["owner"] },
          },
        ],
      },
    ],
    calculations: { total: 10 },
    decimalCalculations: { amount: "10.00" },
  };
  const fetchRequest = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ kind: "ready", progress }))
    .mockResolvedValueOnce(Response.json({ kind: "ready", progress: { ...progress, ...changes } }));
  const session = createFormSession({
    initial: { form },
    transport: createFetchFormTransport({
      submitUrl: "/submit",
      previewUrl: "/preview",
      fetch: fetchRequest,
    }),
  });

  await expect(session.preview()).resolves.toEqual({ kind: "ready", progress });
  expect(session.getSnapshot().progress).toEqual(progress);
  await expect(session.preview()).resolves.toEqual({ kind: "unavailable", reason: "transport" });
  expect(session.getSnapshot().progress).toBeNull();
});

function stepWithInvalidRepeatRow() {
  return {
    id: "contacts",
    complete: true,
    fieldIds: ["people"],
    requiredFieldIds: [],
    repeatItems: [{ path: null, fieldIds: ["role"], requiredFieldIds: ["role"] }],
  };
}

it("checks the exact UTF-8 request before sending and allows an exact fit", async () => {
  const command = {
    form: { id: "form", revisionId: "revision" },
    answers: { name: "例🏠" },
    intent: "save",
    idempotencyKey: "one",
  } as const;
  const bytes = new TextEncoder().encode(JSON.stringify(command)).byteLength;
  const fetchRequest = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ kind: "committed" }));
  function transport(maxBodyBytes: number) {
    return createFetchFormTransport({ submitUrl: "/submit", fetch: fetchRequest, maxBodyBytes });
  }
  expect(() => transport(NaN)).toThrow(TypeError);
  await expect(transport(bytes - 1).submit(command)).resolves.toEqual({
    kind: "rejected",
    problem: { code: "PAYLOAD_TOO_LARGE" },
  });
  expect(fetchRequest).not.toHaveBeenCalled();
  await expect(transport(bytes).submit(command)).resolves.toEqual({ kind: "committed" });
});
