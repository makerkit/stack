import { expect, test } from "@playwright/test";
import { Pool } from "pg";
import type { DraftRef, Receipt } from "@makerkit/forms";

test("resumes a draft, requires a high-budget explanation, and tracks three approvals", async ({
  page,
}) => {
  const title = `Library conference ${crypto.randomUUID()}`;
  await page.goto("/funding.html");
  await page.getByLabel("Activity name").fill(title);
  await expect(page.getByLabel("Destination")).toHaveCount(0);
  await page.getByLabel("Attendance format").selectOption("travel");
  await page.getByLabel("Destination").fill("Denver");
  await page.getByLabel("Start date").fill("2027-04-10");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.locator("#notice")).toContainText("Draft saved");
  await page.reload();
  await expect(page.getByLabel("Activity name")).toHaveValue(title);
  await expect(page.getByLabel("Destination")).toHaveValue("Denver");
  await page.getByRole("button", { name: "Continue to budget" }).click();

  await page.getByRole("button", { name: "Add expense" }).click();
  await page.getByLabel("Description").fill("Conference registration");
  await page.getByLabel("Amount (USD)").fill("1600.50");
  await page.getByLabel("Amount (USD)").press("Tab");
  await expect(page.getByText("$1,600.50", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Budget justification")).toHaveAttribute("aria-required", "true");
  await page.getByRole("button", { name: "Send for approval" }).click();
  await expect(page.locator("#notice")).toContainText("Check the highlighted answers");
  await page
    .getByLabel("Budget justification")
    .fill("Registration includes three days of workshops.");
  const submittedKeys: string[] = [];
  await page.route("**/api/funding/submit", async (route) => {
    const body = route.request().postDataJSON() as { idempotencyKey: string };
    submittedKeys.push(body.idempotencyKey);
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    if (submittedKeys.length === 1) await route.abort();
    else await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Send for approval" }).click();
  await expect(page.locator("#notice")).toContainText("Could not confirm the write");
  await page.getByRole("button", { name: "Send for approval" }).click();
  await expect(page.getByRole("heading", { name: "Your requests" })).toBeVisible();
  expect(submittedKeys).toEqual([submittedKeys[0], submittedKeys[0]]);
  const card = page.getByRole("article").filter({ hasText: title });
  await expect(card).toContainText("Supervisor · pending");

  for (const [role, text] of [
    ["supervisor", "Supervisor · pending"],
    ["department", "Department · pending"],
    ["finance", "Finance · pending"],
  ] as const) {
    await page.getByLabel("Demo role").selectOption(role);
    await expect(card).toContainText(text);
    await card.getByRole("button", { name: "Approve" }).click();
    await expect(page.locator("#notice")).toHaveText("Decision recorded.");
    await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
  }

  await page.getByLabel("Demo role").selectOption("staff-member");
  await page.getByRole("button", { name: "Track requests" }).click();
  await expect(card).toContainText("Finance · approved");
  await expect(card.locator("strong")).toHaveText("approved");
});

test("replays finalization and allows only one concurrent decision to advance", async ({
  request,
}) => {
  const endpoint = "/api/funding";
  const formResponse = await request.get(`${endpoint}/form`);
  const { ref } = await formResponse.json();
  const command = {
    form: ref,
    intent: "finalize",
    idempotencyKey: crypto.randomUUID(),
    answers: {
      title: "Online training replay check",
      format: "remote",
      startDate: "2027-05-14",
      expenses: [{ id: "course", values: { item: "Course access", cents: 20000 } }],
    },
  };
  const first = await request.post(`${endpoint}/submit`, { data: command });
  expect(first.ok(), await first.text()).toBe(true);
  const { receipt } = await first.json();
  const replay = await request.post(`${endpoint}/submit`, { data: command });
  expect(await replay.json()).toMatchObject({
    receipt: { replayed: true, submission: receipt.submission },
  });

  const id = receipt.submission.id;
  const decide = (actor: string, decision: string) =>
    request.post(`${endpoint}/decide/${id}`, {
      headers: { "x-funding-demo-actor": actor },
      data: { decision },
    });

  expect((await decide("finance", "approved")).status()).toBe(409);
  const competing = await Promise.all([
    decide("supervisor", "approved"),
    decide("supervisor", "approved"),
  ]);
  const statuses = competing.map((response) => response.status());
  expect(statuses.sort((left, right) => left - right)).toEqual([200, 409]);
  expect((await decide("department", "rejected")).status()).toBe(200);
  expect((await decide("finance", "approved")).status()).toBe(409);

  const list = await request.get(`${endpoint}/requests`);
  const rows = (await list.json()) as { id: string; status: string }[];
  expect(rows.filter((row) => row.id === id)).toEqual([
    expect.objectContaining({ status: "rejected" }),
  ]);
});

test("rolls back a finalized draft and its approval when the app write fails", async ({
  request,
}) => {
  const connectionString = process.env.FUNDING_DATABASE_URL;
  test.skip(!connectionString, "Run with the example’s disposable PostgreSQL URL.");
  const pool = new Pool({ connectionString });
  const endpoint = "/api/funding";
  const response = await request.get(`${endpoint}/form`);
  const { ref } = await response.json();
  const draftResult = await request.post(`${endpoint}/submit`, {
    data: {
      form: ref,
      intent: "save",
      idempotencyKey: crypto.randomUUID(),
      answers: {
        title: "Rollback check",
        format: "remote",
        startDate: "2027-05-14",
        expenses: [{ id: "course", values: { item: "Course access", cents: 20000 } }],
      },
    },
  });
  expect(draftResult.ok(), await draftResult.text()).toBe(true);
  const { receipt } = (await draftResult.json()) as { receipt: Receipt };
  const submission: DraftRef = receipt.submission;
  if (!/^[0-9a-f-]{36}$/.test(submission.id)) throw new Error("Expected a submission UUID.");

  const command = { submission, intent: "finalize", idempotencyKey: crypto.randomUUID() };
  const constraint = `rollback_${crypto.randomUUID().replaceAll("-", "")}`;
  try {
    await pool.query(`
      alter table funding_request add constraint ${constraint}
      check (submission_id <> '${submission.id}'::uuid) not valid
    `);
    try {
      expect((await request.post(`${endpoint}/submit`, { data: command })).status()).toBe(500);
      const unchanged = await request.get(`${endpoint}/draft/${submission.id}`);
      expect(await unchanged.json()).toMatchObject({
        submission: { status: "draft", ref: submission },
      });
      const approvals = await pool.query(
        "select id from makerkit_approvals.approval where tenant_id = $1 and record_id = $2",
        ["northbank-campus", submission.id],
      );
      expect(approvals.rowCount).toBe(0);
    } finally {
      await pool.query(`alter table funding_request drop constraint ${constraint}`);
    }

    const recovered = await request.post(`${endpoint}/submit`, { data: command });
    expect(await recovered.json()).toMatchObject({
      receipt: { status: "finalized", replayed: false, submission: { id: submission.id } },
    });
  } finally {
    await pool.end();
  }
});

test("retains conditional answers in a draft and clears them on final submission", async ({
  page,
}) => {
  const title = `Conditional budget ${crypto.randomUUID()}`;
  await page.goto("/funding.html");
  await page.getByLabel("Activity name").fill(title);
  await page.getByLabel("Attendance format").selectOption("travel");
  await page.getByLabel("Destination").fill("Denver");
  await page.getByLabel("Start date").fill("2027-04-10");
  await page.getByLabel("Attendance format").selectOption("remote");
  await expect(page.getByLabel("Destination")).toHaveCount(0);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.locator("#notice")).toContainText("Draft saved");

  await page.reload();
  await expect(page.getByLabel("Attendance format")).toHaveValue("remote");
  await page.getByLabel("Attendance format").selectOption("travel");
  await expect(page.getByLabel("Destination")).toHaveValue("Denver");
  await page.getByLabel("Attendance format").selectOption("remote");
  await expect(page.getByLabel("Destination")).toHaveCount(0);
  await page.getByRole("button", { name: "Continue to budget" }).click();

  await page.getByRole("button", { name: "Add expense" }).click();
  await page.getByLabel("Description").fill("Program costs");
  await page.getByLabel("Amount (USD)").fill("1600");
  await page.getByLabel("Amount (USD)").press("Tab");
  await page.getByLabel("Budget justification").fill("On-site workshops");
  await page.getByLabel("Amount (USD)").fill("200");
  await page.getByLabel("Amount (USD)").press("Tab");
  await expect(page.getByLabel("Budget justification")).toHaveCount(0);

  const submissionRequest = page.waitForRequest("**/api/funding/submit");
  await page.getByRole("button", { name: "Send for approval" }).click();
  const request = await submissionRequest;
  const command = request.postDataJSON();
  expect(command.intent).toBe("finalize");
  // The justification only existed locally, whereas the destination was in the saved draft.
  expect(command.changes.clear).toEqual(expect.arrayContaining(["destination", "justification"]));
  await expect(page.getByRole("heading", { name: "Your requests" })).toBeVisible();
  const card = page.getByRole("article").filter({ hasText: title });
  await expect(card).toContainText("Online");
  await expect(card).not.toContainText("Denver");
});
