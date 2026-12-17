import { PermanentFailure } from "@makerkit/stack-kit";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vite-plus/test";
import { createDataExports, isDataExportsError } from "../src/index.ts";
import type {
  AuthorizationDecision,
  CsvRow,
  DataExportsStore,
  ExportStatus,
  Page,
} from "../src/index.ts";
import { createTestDataExports } from "../src/testing.ts";
import type { TestDataExports } from "../src/testing.ts";

const access = { id: "export-1", actorId: "operator" };
let open: TestDataExports | undefined;

afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function exportRows(
  rows: readonly CsvRow[],
  options: { formulaEscaping?: "prefix" | "none"; columns?: string[] } = {},
): Promise<string> {
  open = await createTestDataExports({ readPage: async () => ({ rows, next: null }) });
  const exports = open.service.forTenant("tenant");
  await exports.request({
    ...access,
    snapshot: "snapshot",
    columns: options.columns ?? rows[0]?.map((_, index) => `C${index}`) ?? ["C0"],
    expiresAt: new Date(Date.now() + 60_000),
    ...(options.formulaEscaping ? { formulaEscaping: options.formulaEscaping } : {}),
  });
  expect(await exports.advance({ id: access.id })).toEqual({ status: "done" });
  return new Response(await exports.downloadStream(access)).text();
}

function body(csv: string): string {
  return csv.slice(csv.indexOf("\r\n") + 2);
}

describe("CSV formula neutralization", () => {
  test("keeps strict numeric strings unprefixed and still prefixes formulas", async () => {
    const csv = await exportRows([["-5", "+1.5e3", "=SUM(A1)", "-1+1", "@cmd", " -5"]]);
    expect(body(csv)).toBe(`"-5","+1.5e3","'=SUM(A1)","'-1+1","'@cmd","' -5"\r\n`);
  });

  test("formulaEscaping none writes formulas verbatim, header included", async () => {
    const csv = await exportRows([["=SUM(A1)"]], { formulaEscaping: "none", columns: ["=Total"] });
    expect(csv).toBe(`"=Total"\r\n"=SUM(A1)"\r\n`);
  });

  test("null is an unquoted empty field and the empty string a quoted one", async () => {
    const csv = await exportRows([[null, "", 0, false, 9007199254740993n]]);
    expect(body(csv)).toBe(`,"","0","false","9007199254740993"\r\n`);
  });
});

test("reusing a command cannot redirect a worker, a download or a cancellation", async () => {
  open = await createTestDataExports({
    clock: fakeClock(),
    authorize: async ({ actor }) => actor === access.actorId,
    readPage: async ({ id }) => ({ rows: [[id]], next: null }),
  });
  const client = open.service.forTenant("tenant");
  const other = { ...access, id: "other" };
  for (const input of [access, other]) {
    await client.request({ ...input, snapshot: "s", columns: ["ID"], expiresAt: "2026-01-02" });
  }
  const job = { ...access };
  const advance = client.advance(job);
  job.id = other.id;
  expect(await advance).toEqual({ status: "done" });
  const lookup = { ...access };
  const status = client.status(lookup);
  lookup.id = other.id;
  expect(await status).toMatchObject({ id: access.id, status: "ready" });
  const download = { ...access };
  const stream = await client.downloadStream(download);
  download.actorId = "another-actor";
  expect(body(await new Response(stream).text())).toBe('"export-1"\r\n');
  const cancel = { ...access };
  const pending = client.cancel(cancel);
  cancel.id = other.id;
  await pending;
  expect(await client.status(other)).toMatchObject({ status: "queued" });
});

describe("one clock per call", () => {
  test("with a fake clock past expiry, status and download agree that the export expired", async () => {
    // The database clock is the real time, far past this fake clock's 2026-01-01 start. Before
    // the fix, the store filtered on statement_timestamp() and hid a run the SDK saw as live.
    const clock = fakeClock("2026-01-01T00:00:00Z");
    open = await createTestDataExports({
      clock,
      readPage: async () => ({ rows: [["a"]], next: null }),
    });
    const exports = open.service.forTenant("tenant");
    await exports.request({
      ...access,
      snapshot: "s",
      columns: ["A"],
      expiresAt: "2026-01-01T01:00:00Z",
    });
    expect(await exports.advance({ id: access.id })).toEqual({ status: "done" });
    expect(await exports.status(access)).toEqual({
      id: access.id,
      status: "ready",
      columns: ["A"],
      rows: 1,
      expiresAt: "2026-01-01T01:00:00.000Z",
    });
    await expect(exports.download(access)).resolves.toBeDefined();

    clock.advance(60 * 60_000);
    const status = await exports.status(access).catch((error: unknown) => error);
    const download = await exports.download(access).catch((error: unknown) => error);
    expect(isDataExportsError(status, "NOT_FOUND")).toBe(true);
    expect(isDataExportsError(download, "NOT_FOUND")).toBe(true);
  });

  test("purgeExpired({ before }) sweeps every tenant and refuses a future cutoff", async () => {
    const clock = fakeClock("2026-01-01T00:00:00Z");
    open = await createTestDataExports({ clock });
    for (const tenant of ["a", "b"]) {
      await open.service
        .forTenant(tenant)
        .request({ ...access, snapshot: "s", columns: ["A"], expiresAt: "2026-01-01T00:10:00Z" });
    }
    clock.advance(20 * 60_000);
    const before = new Date("2026-01-01T00:05:00Z");
    const sweep = open.service.purgeExpired({ before });
    before.setTime(clock.now().getTime());
    await expect(sweep).resolves.toEqual({
      runs: 0,
      parts: 0,
    });
    await expect(open.service.purgeExpired({ before: "2026-02-01T00:00:00Z" })).rejects.toSatisfy(
      (error: unknown) => isDataExportsError(error, "INVALID_INPUT"),
    );
    await expect(open.service.purgeExpired()).resolves.toEqual({ runs: 2, parts: 2 });
  });

  test("status reads the clock once; advance once for the lookup and once for its write", async () => {
    const clock = fakeClock("2026-01-01T00:00:00Z");
    const now = vi.spyOn(clock, "now");
    open = await createTestDataExports({
      clock,
      readPage: async () => ({ rows: [["a"]], next: "1" }),
    });
    const exports = open.service.forTenant("tenant");
    await exports.request({ ...access, snapshot: "s", columns: ["A"], expiresAt: "2026-01-02" });
    now.mockClear();
    await exports.status(access);
    expect(now).toHaveBeenCalledTimes(1);
    now.mockClear();
    expect(await exports.advance({ id: access.id })).toEqual({ status: "more" });
    expect(now).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["appends a page", async () => ({ rows: [["a"]], next: null })],
    [
      "records a failed read",
      async () => {
        throw new Error("source offline");
      },
    ],
  ])("advance never %s after the export expired while the page was being read", async (_, read) => {
    const clock = fakeClock("2026-01-01T00:00:00Z");
    open = await createTestDataExports({
      clock,
      readPage: async () => {
        clock.advance(60 * 60_000);
        return read();
      },
    });
    const exports = open.service.forTenant("tenant");
    await exports.request({
      ...access,
      snapshot: "s",
      columns: ["A"],
      expiresAt: "2026-01-01T00:30:00Z",
    });

    expect(await exports.advance({ id: access.id })).toEqual({ status: "lease_lost" });
    // Seen from before expiry, the run is untouched: still queued, with no rows or attempts.
    const scope = { tenantId: "tenant", id: access.id };
    expect(await open.store.get(scope, new Date("2026-01-01T00:00:00Z"))).toMatchObject({
      status: "queued",
      nextPart: 1,
      rows: 0,
      attempts: 0,
    });
  });
});

describe("worker retries", () => {
  test("the stored row count and cursor describe the rendered bytes when a host reuses a page", async () => {
    const page = { rows: [["first"]], next: "page-two" as string | null };
    let rendering = false;
    open = await createTestDataExports({
      async readPage({ after }) {
        if (after === "page-two") return { rows: [["second"]], next: null };
        rendering = true;
        return page;
      },
      async authorize({ operation }) {
        if (operation === "advance" && rendering) {
          page.rows.push(["extra"]);
          page.next = null;
          rendering = false;
        }
        return true;
      },
    });
    const client = open.service.forTenant("tenant");
    await client.request({
      ...access,
      columns: ["A"],
      snapshot: "s",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await client.advance(access)).toEqual({ status: "more" });
    expect(await client.status(access)).toMatchObject({ rows: 1 });
    expect(await client.advance(access)).toEqual({ status: "done" });
    expect(await client.status(access)).toMatchObject({ rows: 2 });
    expect(await new Response(await client.downloadStream(access)).text()).toBe(
      '"A"\r\n"first"\r\n"second"\r\n',
    );
  });

  test("a page with an unstoreable cursor or a missing cell fails without advancing", async () => {
    const sparse: string[] = [];
    sparse.length = 1;
    const pages: Page[] = [
      { rows: [["ok"]], next: "a\0b" },
      { rows: [["ok"]], next: "\ud800" },
      { rows: [sparse], next: null },
    ];
    open = await createTestDataExports({ readPage: async ({ id }) => pages[Number(id)]! });
    const client = open.service.forTenant("tenant");
    for (const index of pages.keys()) {
      const input = {
        ...access,
        id: String(index),
        columns: ["A"],
        snapshot: "s",
        expiresAt: new Date(Date.now() + 60_000),
      };
      await client.request(input);
      expect(await client.advance(input)).toEqual({ status: "failed", code: "INVALID_PAGE" });
      expect(await client.status(input)).toMatchObject({ status: "failed", rows: 0 });
    }
  });

  test("retry budgets are bounded, validated with library errors and copied", async () => {
    open = await createTestDataExports();
    const options = {
      store: open.store,
      authorize: async () => true,
      readPage: async () => {
        throw new Error("offline");
      },
    };
    const retry = { maxAttempts: 2, initialDelayMs: 10, maxDelayMs: 10, multiplier: 1 };
    for (const maxAttempts of [0, 2_147_483_648]) {
      expect(() =>
        createDataExports({ ...options, retry: { ...retry, maxAttempts } }),
      ).toThrowError(
        expect.objectContaining({
          name: "DataExportsError",
          code: "INVALID_INPUT",
          details: expect.objectContaining({ path: "retry.maxAttempts" }),
        }),
      );
    }
    const client = createDataExports({ ...options, retry }).forTenant("tenant");
    retry.maxAttempts = 1;
    await client.request({
      ...access,
      columns: ["A"],
      snapshot: "s",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await client.advance(access)).toEqual({
      status: "retry",
      delayMs: 10,
      code: "READ_FAILED",
    });
    expect(await client.advance(access)).toEqual({ status: "failed", code: "READ_FAILED" });
  });

  test("expiry and sweep dates reject rollovers, local dates and sub-millisecond truncation", async () => {
    open = await createTestDataExports({ clock: fakeClock() });
    const client = open.service.forTenant("tenant");
    const input = { ...access, columns: ["A"], snapshot: "s" };
    for (const expiresAt of [
      "2026-02-30T05:00:00Z",
      "04/07/2026",
      "2026-02-01T12:34:00",
      "2026-02-01T12:34:00.0001Z",
      "2026-02-01T24:00:00Z",
    ]) {
      await expect(client.request({ ...input, expiresAt })).rejects.toMatchObject({
        code: "INVALID_INPUT",
        details: { path: "expiresAt" },
      });
    }
    await expect(client.purgeExpired({ before: "2025-02-30" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { path: "before" },
    });
    await expect(client.purgeExpired(null as never)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(await client.request({ ...input, expiresAt: "2028-02-29T08:00:00+08:00" })).toEqual({
      status: "created",
    });
    expect(await client.request({ ...input, expiresAt: "2028-02-29" })).toEqual({
      status: "duplicate",
    });
  });

  test("retries a failing read with the policy's delay, then fails permanently", async () => {
    let failure: unknown = new Error("source offline");
    open = await createTestDataExports({
      retry: { maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 10_000, multiplier: 2 },
      readPage: async (): Promise<Page> => {
        throw failure;
      },
    });
    const exports = open.service.forTenant("tenant");
    await exports.request({
      ...access,
      snapshot: "s",
      columns: ["A"],
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await exports.advance({ id: access.id })).toEqual({
      status: "retry",
      delayMs: 1000,
      code: "READ_FAILED",
    });
    expect(await exports.advance({ id: access.id })).toEqual({
      status: "retry",
      delayMs: 2000,
      code: "READ_FAILED",
    });
    failure = new PermanentFailure("snapshot deleted");
    expect(await exports.advance({ id: access.id })).toEqual({
      status: "failed",
      code: "READ_FAILED",
    });
    expect((await exports.status(access)).status).toBe("failed");
    expect(await exports.advance({ id: access.id })).toEqual({ status: "idle" });
    await expect(exports.download(access)).rejects.toSatisfy((error: unknown) =>
      isDataExportsError(error, "NOT_READY"),
    );
  });

  test("an invalid page fails the run permanently with INVALID_PAGE", async () => {
    let reads = 0;
    open = await createTestDataExports({
      retry: { maxAttempts: 3, initialDelayMs: 0, maxDelayMs: 0, multiplier: 1 },
      // A host bug: the row has two cells for one column. Reading it again cannot help.
      readPage: async () => {
        reads++;
        return { rows: [["a", "b"]], next: null };
      },
    });
    const exports = open.service.forTenant("tenant");
    await exports.request({
      ...access,
      snapshot: "s",
      columns: ["only"],
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await exports.advance({ id: access.id })).toEqual({
      status: "failed",
      code: "INVALID_PAGE",
    });
    expect(await exports.status(access)).toMatchObject({ status: "failed", rows: 0 });
    expect(await exports.advance({ id: access.id })).toEqual({ status: "idle" });
    expect(reads).toBe(1);
  });

  test("an oversized page counts as an attempt, so a smaller limit can still finish the run", async () => {
    // Two of these rows render to more than the 1 MiB part limit; one fits.
    const wide = "x".repeat(600 * 1024);
    open = await createTestDataExports({
      retry: { maxAttempts: 2, initialDelayMs: 500, maxDelayMs: 500, multiplier: 1 },
      readPage: async ({ after, limit }) => {
        const start = after === null ? 0 : Number(after);
        const rows = Array.from({ length: Math.min(limit, 4 - start) }, () => [wide]);
        const end = start + rows.length;
        return { rows, next: end === 4 ? null : String(end) };
      },
    });
    const exports = open.service.forTenant("tenant");
    await exports.request({
      ...access,
      snapshot: "s",
      columns: ["A"],
      expiresAt: new Date(Date.now() + 60_000),
    });
    const tooLarge = { status: "retry", delayMs: 500, code: "PAGE_TOO_LARGE" };
    expect(await exports.advance({ id: access.id, limit: 2 })).toEqual(tooLarge);
    expect(await exports.advance({ id: access.id, limit: 1 })).toEqual({ status: "more" });
    // Attempts count per page, and a worker that never shrinks the page runs out of them.
    expect(await exports.advance({ id: access.id, limit: 2 })).toEqual(tooLarge);
    expect(await exports.advance({ id: access.id, limit: 2 })).toEqual({
      status: "failed",
      code: "PAGE_TOO_LARGE",
    });
    expect(await exports.status(access)).toMatchObject({ status: "failed", rows: 1 });
  });
});

describe("authorization", () => {
  test("refuses to disclose export existence before authorization, with a reason for logs", async () => {
    const get = vi.fn();
    const store = { get } as unknown as DataExportsStore;
    const exports = createDataExports({
      store,
      clock: fakeClock(),
      authorize: async () => ({ allowed: false, reason: "not_a_member" }),
      readPage: vi.fn(),
    }).forTenant("tenant");
    const error = await exports.status(access).catch((caught: unknown) => caught);
    expect(isDataExportsError(error, "NOT_FOUND")).toBe(true);
    expect(get).not.toHaveBeenCalled();
    const cause = (error as Error).cause;
    expect(isDataExportsError(cause, "FORBIDDEN")).toBe(true);
    expect((cause as { details: unknown }).details).toEqual({
      operation: "read",
      reason: "not_a_member",
    });
    expect(JSON.stringify(error)).not.toContain("not_a_member");
  });

  test.each([
    ["free text with personal data", "alice@example.com is not a member"],
    ["an uppercase code", "NOT_MEMBER"],
    ["a code over 64 characters", `a${"b".repeat(64)}`],
    ["a non-string", { email: "alice@example.com" }],
  ])("records a denial reason that is %s as null", async (_, reason) => {
    const exports = createDataExports({
      store: {} as DataExportsStore,
      clock: fakeClock(),
      authorize: async () => ({ allowed: false, reason }) as AuthorizationDecision,
      readPage: vi.fn(),
    }).forTenant("tenant");
    const error = await exports.status(access).catch((caught: unknown) => caught);
    expect(isDataExportsError(error, "NOT_FOUND")).toBe(true);
    const cause = (error as Error).cause;
    expect((cause as { details: unknown }).details).toEqual({ operation: "read", reason: null });
  });

  test("a different request under a taken ID throws KEY_CONFLICT; a retry is a duplicate", async () => {
    open = await createTestDataExports();
    const exports = open.service.forTenant("tenant");
    const request = {
      ...access,
      snapshot: "s",
      columns: ["A"],
      expiresAt: new Date(Date.now() + 60_000),
    };
    expect(await exports.request(request)).toEqual({ status: "created" });
    expect(await exports.request(request)).toEqual({ status: "duplicate" });
    await expect(exports.request({ ...request, snapshot: "t" })).rejects.toSatisfy(
      (error: unknown) => isDataExportsError(error, "KEY_CONFLICT"),
    );
  });

  test("rejects invalid input with INVALID_INPUT and a path", async () => {
    open = await createTestDataExports();
    await expect(
      open.service
        .forTenant("tenant")
        .request({ ...access, snapshot: "s", columns: [], expiresAt: "soon" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { path: "columns" } });
    expect(() => open?.service.forTenant("")).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });
});

describe("types", () => {
  test("downloadStream feeds a Response and status hides internals", () => {
    type Client = ReturnType<TestDataExports["service"]["forTenant"]>;
    expectTypeOf<Awaited<ReturnType<Client["downloadStream"]>>>().toExtend<BodyInit>();
    const respond = (stream: Awaited<ReturnType<Client["downloadStream"]>>) => new Response(stream);
    expectTypeOf(respond).returns.toEqualTypeOf<Response>();
    expectTypeOf<ExportStatus>().not.toHaveProperty("cursor");
    expectTypeOf<ExportStatus>().not.toHaveProperty("snapshot");
    expectTypeOf<ExportStatus>().not.toHaveProperty("generation");
    expectTypeOf<ExportStatus>().not.toHaveProperty("actorId");
  });
});
