import { describe, expect, it } from "vite-plus/test";
import {
  assertTestDatabaseName,
  connectionErrorMessage,
  describeTarget,
  quoteIdent,
  readTestDatabaseUrl,
  testDatabaseName,
  withDatabase,
} from "../src/integration.ts";

describe("readTestDatabaseUrl", () => {
  it("throws naming the variable and the docker compose hint when missing", () => {
    expect(() => readTestDatabaseUrl({})).toThrowError(/STACK_TEST_DATABASE_URL/);
    expect(() => readTestDatabaseUrl({})).toThrowError(/docker compose up -d/);
    expect(() => readTestDatabaseUrl({})).toThrowError(/\.env\.example/);
  });
  it("ignores DATABASE_URL", () => {
    expect(() => readTestDatabaseUrl({ DATABASE_URL: "postgres://x@h/db" })).toThrowError(
      /STACK_TEST_DATABASE_URL/,
    );
  });
  it("returns the value", () => {
    expect(readTestDatabaseUrl({ STACK_TEST_DATABASE_URL: "postgres://a@h/db" })).toBe(
      "postgres://a@h/db",
    );
  });
});

describe("testDatabaseName", () => {
  it("builds template and worker names", () => {
    expect(testDatabaseName({ runId: "abc1", pkg: "postgres" })).toBe("booking_test_abc1_postgres");
    expect(testDatabaseName({ runId: "abc1", pkg: "postgres", worker: 3 })).toBe(
      "booking_test_abc1_postgres_3",
    );
  });
  it.each(["Upper", 'a"b', "a;b", "a b", "a-b", ""])("rejects unsafe component %j", (bad) => {
    expect(() => testDatabaseName({ runId: bad, pkg: "p" })).toThrow();
    expect(() => testDatabaseName({ runId: "r", pkg: bad })).toThrow();
    expect(() => testDatabaseName({ runId: "r", pkg: "p", worker: bad })).toThrow();
  });
  it("rejects names over 63 bytes", () => {
    expect(() => testDatabaseName({ runId: "r", pkg: "a".repeat(60) })).toThrowError(/63/);
    expect(
      testDatabaseName({ runId: "r", pkg: "a".repeat(63 - "booking_test_r_".length) }),
    ).toHaveLength(63);
  });
});

describe("assertTestDatabaseName", () => {
  it.each([
    "postgres",
    "booking",
    "template1",
    "template0",
    "booking_test",
    "Booking_test_x",
    'booking_test_a"b',
  ])("rejects %s", (name) => {
    expect(() => assertTestDatabaseName(name)).toThrow();
  });
  it("accepts a valid name", () => {
    expect(() => assertTestDatabaseName("booking_test_abc_postgres")).not.toThrow();
  });
});

describe("quoteIdent", () => {
  it("wraps and doubles quotes", () => {
    expect(quoteIdent("booking_test_a")).toBe('"booking_test_a"');
    expect(quoteIdent('a"b')).toBe('"a""b"');
  });
});

describe("connection error", () => {
  const url = "postgres://booking:s3cretpw@localhost:5432/booking";
  it("names host:port/database, never the password", () => {
    const message = connectionErrorMessage(
      url,
      Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
    );
    expect(message).toContain("localhost:5432/booking");
    expect(message).toContain("ECONNREFUSED");
    expect(message).toContain("docker compose up -d");
    expect(message).not.toContain("s3cretpw");
    expect(describeTarget(url)).not.toContain("s3cretpw");
  });
  it("swaps the database", () => {
    expect(withDatabase(url, "booking_test_a_b")).toBe(
      "postgres://booking:s3cretpw@localhost:5432/booking_test_a_b",
    );
  });
});

describe("CI7 malformed database URL redaction", () => {
  const malformed = "postgres://booking:hunter2/secret@localhost:5432/booking";

  it.each([
    ["describeTarget", () => describeTarget(malformed)],
    ["withDatabase", () => withDatabase(malformed, "booking_test_r_p")],
    ["connectionErrorMessage", () => connectionErrorMessage(malformed, {})],
  ] as const)("%s never exposes credentials in errors or enumerable properties", (_name, call) => {
    let caught: unknown;

    try {
      call();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("Invalid STACK_TEST_DATABASE_URL.");
    expect((caught as Error).message).not.toContain("hunter2");
    expect(JSON.stringify(caught)).not.toContain("hunter2");
    expect(
      Object.values(caught as Error)
        .map(String)
        .join(" "),
    ).not.toContain("hunter2");
  });
});
