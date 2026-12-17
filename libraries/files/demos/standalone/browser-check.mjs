import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chromium } from "playwright";

const baseURL = `http://127.0.0.1:${process.env.PORT ?? 4175}`;
const browser = await chromium.launch(
  process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {},
);
const alice = { username: "alice", password: process.env.DEMO_ALICE_PASSWORD ?? "alice-local" };
const bob = { username: "bob", password: process.env.DEMO_BOB_PASSWORD ?? "bob-local" };
const payload = {
  name: "multipart.csv",
  mimeType: "text/csv",
  buffer: Buffer.alloc(12 * 1024 ** 2 + 19, 0x61),
};
const sha256 = createHash("sha256").update(payload.buffer).digest("hex");

async function selectAndSubmit(page, file, id) {
  await page.goto(baseURL);
  await page.getByLabel("File", { exact: true }).setInputFiles(file);
  if (id) await page.getByLabel("Resume ID").fill(id);
  await page.getByRole("button", { name: "Upload and attach" }).click();
}

try {
  const initial = await browser.newContext({ baseURL, httpCredentials: alice });
  const interrupted = await initial.newPage();
  const firstPart = interrupted.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).searchParams.get("partNumber") === "1",
  );
  await interrupted.route("**/*partNumber=*", async (route) => {
    const part = new URL(route.request().url()).searchParams.get("partNumber");
    if (part === "1" || route.request().method() !== "PUT") await route.continue();
    else await route.abort();
  });
  await selectAndSubmit(interrupted, payload);
  const uploaded = await firstPart;
  assert.ok(uploaded.ok());
  assert.ok(await uploaded.headerValue("etag"));
  const id = await interrupted.getByLabel("Resume ID").inputValue();
  assert.ok(id);
  await initial.close();

  const resumed = await browser.newContext({ baseURL, httpCredentials: alice });
  const page = await resumed.newPage();
  const changed = { ...payload, buffer: Buffer.alloc(payload.buffer.length, 0x62) };
  await selectAndSubmit(page, changed, id);
  await page.getByText("CONFLICT", { exact: true }).waitFor();

  const transferParts = [];
  page.on("request", (request) => {
    const part = new URL(request.url()).searchParams.get("partNumber");
    if (request.method() === "PUT" && part) transferParts.push(Number(part));
  });
  await selectAndSubmit(page, payload, id);
  await page.getByRole("link", { name: "Download attachment" }).waitFor();
  assert.deepEqual(transferParts, [2, 3]);
  const download = await resumed.request.get(`/api/download/${id}`);
  assert.equal(download.status(), 200);
  assert.equal(
    createHash("sha256")
      .update(await download.body())
      .digest("hex"),
    sha256,
  );

  const outsider = await browser.newContext({ baseURL, httpCredentials: bob });
  for (const { operation, body } of [
    { operation: "resume", body: { id, sha256 } },
    { operation: "complete", body: { id } },
    { operation: "claim", body: { id } },
  ]) {
    assert.equal((await outsider.request.post(`/api/${operation}`, { data: body })).status(), 404);
  }
  assert.equal((await outsider.request.get(`/api/download/${id}`)).status(), 404);
  console.log(
    "Browser uploaded part 1, reopened without cache, refused different bytes, uploaded only parts 2 and 3, then attached and downloaded identical bytes. Other tenant refused.",
  );
} finally {
  await browser.close();
}
