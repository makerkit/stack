// A consumer's unit test: only the public `./testing` helper and the client API, no server.
import { expect, test } from "vite-plus/test";
import { createTestDataExports } from "../src/testing.ts";

test("a host exports two pages and downloads the CSV", async () => {
  const pages = new Map([
    [null, { rows: [["Ada", 1]], next: "1" }],
    ["1", { rows: [["Grace", 2]], next: null }],
  ]);
  const { service, close } = await createTestDataExports({
    readPage: async ({ after }) => pages.get(after) ?? { rows: [], next: null },
  });
  try {
    const exports = service.forTenant("acme");
    const access = { id: "customers-2026", actorId: "user-1" };
    await exports.request({
      ...access,
      snapshot: "snapshot-1",
      columns: ["Name", "ID"],
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    expect(await exports.advance({ id: access.id })).toEqual({ status: "more" });
    expect(await exports.advance({ id: access.id })).toEqual({ status: "done" });
    const csv = await new Response(await exports.downloadStream(access)).text();
    expect(csv).toBe('"Name","ID"\r\n"Ada","1"\r\n"Grace","2"\r\n');
  } finally {
    await close();
  }
});
