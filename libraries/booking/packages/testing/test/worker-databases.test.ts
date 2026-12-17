import { describe, expect, it, vi } from "vite-plus/test";
import {
  TEST_DATABASE_LIKE_PATTERN,
  cloneDatabase,
  matchesTestDatabasePattern,
  readWorkerId,
  selectRunWorkerDatabases,
  workerDatabaseName,
} from "../src/integration.ts";

const noSleep = async () => {};
const err = (code: string) => Object.assign(new Error(code), { code });

describe("worker database names", () => {
  it("derives from the template name and worker id", () => {
    expect(workerDatabaseName("booking_test_r1_postgres", "3")).toBe("booking_test_r1_postgres_3");
    expect(workerDatabaseName("booking_test_r1_drizzle", "3")).not.toBe(
      workerDatabaseName("booking_test_r1_postgres", "3"),
    );
  });
  it("refuses a non-test template", () => {
    expect(() => workerDatabaseName("postgres", "1")).toThrow();
  });
  it("reads VITEST_POOL_ID, then VITEST_WORKER_ID, defaulting to 1", () => {
    expect(readWorkerId({ VITEST_POOL_ID: "4", VITEST_WORKER_ID: "9" })).toBe("4");
    expect(readWorkerId({ VITEST_WORKER_ID: "9" })).toBe("9");
    expect(readWorkerId({})).toBe("1");
    expect(readWorkerId({ VITEST_POOL_ID: "x; drop" })).toBe("1");
  });
});

describe("cloneDatabase", () => {
  it("issues a quoted CREATE DATABASE ... TEMPLATE", async () => {
    const q = vi.fn(async () => {});
    await cloneDatabase(q, "booking_test_a_p", "booking_test_a_p_1", { sleep: noSleep });
    expect(q).toHaveBeenCalledWith(
      'CREATE DATABASE "booking_test_a_p_1" TEMPLATE "booking_test_a_p"',
    );
  });
  it("retries on 55006 then succeeds", async () => {
    const q = vi.fn().mockRejectedValueOnce(err("55006")).mockRejectedValueOnce(err("55006"));
    q.mockResolvedValue(undefined);
    await cloneDatabase(q, "booking_test_a_p", "booking_test_a_p_1", { sleep: noSleep });
    expect(q).toHaveBeenCalledTimes(3);
  });
  it("throws a clear error after exhausting attempts", async () => {
    const q = vi.fn().mockRejectedValue(err("55006"));
    await expect(
      cloneDatabase(q, "booking_test_a_p", "booking_test_a_p_1", { attempts: 3, sleep: noSleep }),
    ).rejects.toThrowError(/still in use.*55006.*3 attempts/);
    expect(q).toHaveBeenCalledTimes(3);
  });
  it("does not retry other errors", async () => {
    const q = vi.fn().mockRejectedValue(err("42501"));
    await expect(
      cloneDatabase(q, "booking_test_a_p", "booking_test_a_p_1", { sleep: noSleep }),
    ).rejects.toMatchObject({ code: "42501" });
    expect(q).toHaveBeenCalledTimes(1);
  });
  it("treats 42P04 (already exists) as success", async () => {
    await cloneDatabase(
      vi.fn().mockRejectedValue(err("42P04")),
      "booking_test_a_p",
      "booking_test_a_p_1",
    );
  });
  it("refuses unguarded names", async () => {
    const q = vi.fn();
    await expect(cloneDatabase(q, "booking_test_a_p", "mydb")).rejects.toThrow();
    expect(q).not.toHaveBeenCalled();
  });
});

describe("test database pattern", () => {
  it("uses an escaped LIKE pattern", () => {
    expect(TEST_DATABASE_LIKE_PATTERN).toBe("booking\\_test\\_%");
  });
  it("keeps only exact-prefix names", () => {
    const names = [
      "booking_test_x",
      "bookingXtestXx",
      "booking",
      "mydb",
      "booking_tests",
      "postgres",
    ];
    expect(names.filter(matchesTestDatabasePattern)).toEqual(["booking_test_x"]);
  });
});

describe("selectRunWorkerDatabases", () => {
  it("selects only this run's worker clones", () => {
    const names = [
      "booking_test_r1_postgres",
      "booking_test_r1_postgres_1",
      "booking_test_r1_postgres_2",
      "booking_test_r1_drizzle_1",
      "booking_test_r2_postgres_1",
      "booking_test_r1_postgresX1",
      "booking_test_r1_postgres_1x",
      "mydb",
    ];
    expect(selectRunWorkerDatabases(names, "booking_test_r1_postgres")).toEqual([
      "booking_test_r1_postgres_1",
      "booking_test_r1_postgres_2",
    ]);
  });
});
