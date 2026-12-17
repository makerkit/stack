// A consumer's unit test: only the public `./testing` helper and the client API, no server.
import { expect, test } from "vite-plus/test";
import { describeFile } from "../src/browser.ts";
import { createTestFiles, memoryStorage } from "../src/testing.ts";

test("a host uploads, verifies, claims and downloads a file", async () => {
  const storage = memoryStorage();
  const { service, executor, close } = await createTestFiles({ storage });
  try {
    const files = service.forTenant("acme");
    const declaration = await describeFile(new File(["hello"], "hello.txt"));
    const session = await files.start({ actorId: "user-1", requestKey: "upload-1", declaration });
    const access = { actorId: "user-1", id: session.id };
    const part = await files.signPart({ ...access, number: 1, sha256: declaration.sha256 });
    storage.put(part.url, new TextEncoder().encode("hello"));

    expect(await files.complete(access)).toEqual({ status: "verifying" });
    expect(await service.verifyNext()).toMatchObject({ status: "verified" });
    const owned = { ...access, owner: "message:1" };
    await executor.transaction((tx) => files.inTransaction(tx).claim(owned));
    const opened = await files.open(owned);
    expect(await new Response(opened.body).text()).toBe("hello");
  } finally {
    await close();
  }
});
