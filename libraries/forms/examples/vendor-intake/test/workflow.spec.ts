import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { Pool } from "pg";
import { vendorTenant } from "../src/review-store.ts";
import { pruneUploads } from "../src/upload-store.ts";
import { demoSchema } from "../src/demo-schema.ts";

const applicantUrl = process.env.FIELDWORK_BINDING === "rhf" ? "/?binding=rhf" : "/";

async function startDraft(page: Page, company: string, location: "domestic" | "international") {
  await page.goto(applicantUrl);
  await page.getByLabel("Legal company name").fill(company);
  await page.getByLabel("Where is the company registered?").selectOption(location);
  await page.getByRole("button", { name: "Save and continue" }).click();
  await expect(page.getByRole("heading", { name: "Company contacts" })).toBeVisible();
}

async function addContact(page: Page, index: number, email: string) {
  await page.getByRole("button", { name: "Add contact" }).click();
  await page.getByLabel(`Work email ${index}`).fill(email);
}

async function saveDraft(page: Page) {
  const [response] = await Promise.all([
    page.waitForResponse((result) => result.url().endsWith("/api/submit") && result.ok()),
    page.getByRole("button", { name: "Save draft" }).click(),
  ]);
  expect(response.ok()).toBe(true);
  await expect(page.getByRole("status")).toHaveText("Draft saved.");
}

test("searches tenant catalog options and preserves the verified label for reviewers", async ({
  page,
  context,
}) => {
  await startDraft(page, "Lookup workflow vendor", "domestic");
  await addContact(page, 1, "partner@example.test");
  const query = page.getByRole("searchbox", { name: "Search fulfillment partner" });
  const select = page.getByLabel("Fulfillment partner", { exact: true });
  await query.fill("Harbor");
  await expect(select.locator('option[value="harbor"]')).toHaveText("Harbor Logistics");
  await expect(select.locator('option[value="private"]')).toHaveCount(0);
  await select.selectOption("harbor");
  await saveDraft(page);

  await page.reload();
  await expect(select).toHaveValue("harbor");
  await expect(select.locator("option:checked")).toHaveText("Harbor Logistics");

  const pool = new Pool({ connectionString: process.env.STACK_TEST_DATABASE_URL });
  async function updateCatalog(active: boolean, label: string): Promise<void> {
    await pool.query(
      `UPDATE ${demoSchema}.partner SET active = $1, label = $2 WHERE tenant_id = $3 AND id = 'harbor'`,
      [active, label, vendorTenant],
    );
  }
  try {
    await updateCatalog(false, "Harbor Logistics");
    await page.getByRole("button", { name: "Submit registration" }).click();
    await expect(select).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByText("Choose an available value.")).toBeVisible();

    await updateCatalog(true, "Harbor Logistics");
    await page.getByRole("button", { name: "Review answers" }).click();
    const summary = page.getByRole("dialog", { name: "Review your answers" });
    await expect(summary.getByText("Harbor Logistics", { exact: true })).toBeVisible();
    await summary.getByRole("button", { name: "Confirm and submit" }).click();
    await expect(page.getByRole("heading", { name: "Registration received" })).toBeVisible();
    await updateCatalog(true, "Harbor Logistics renamed");

    const reviewer = await context.newPage();
    await reviewer.goto("/review.html");
    await reviewer.getByRole("searchbox", { name: "Search company name" }).fill("unrelated");
    await expect(reviewer.getByText("No registrations match your filters.")).toBeVisible();
    await reviewer.getByRole("searchbox", { name: "Search company name" }).fill("Lookup");
    await reviewer.getByRole("link", { name: "Lookup workflow vendor" }).click();
    await expect(reviewer.getByText("Harbor Logistics", { exact: true })).toBeVisible();
  } finally {
    await updateCatalog(true, "Harbor Logistics");
    await pool.end();
  }
});

test("keeps a nested conditional error with its contact after reordering and resuming", async ({
  page,
}) => {
  await startDraft(page, "Field Service Cooperative", "international");
  await page.getByLabel("Registration number").fill("FS-302");
  await page.getByRole("button", { name: "Submit registration" }).click();
  const add = page.getByRole("button", { name: "Add contact" });
  await expect(add).toBeFocused();
  await expect(add).toHaveAttribute("aria-invalid", "true");
  await addContact(page, 1, "logistics@example.test");
  await addContact(page, 2, "field@example.test");
  await expect(page.getByLabel("Work email 1")).toHaveValue("logistics@example.test");

  const secondContact = page.getByRole("group", { name: "Service locations 2" });
  await secondContact.getByRole("button", { name: "Add service location" }).click();
  await secondContact.getByLabel("Service city 1").fill("Kaohsiung");
  await secondContact.getByLabel("On-site access needed 1").selectOption("true");
  const instructions = () => page.getByLabel("Site access instructions 1");
  await expect(instructions()).toBeVisible();
  await page.getByRole("button", { name: "Submit registration" }).click();
  await expect(instructions()).toBeFocused();
  await expect(instructions()).toHaveAttribute("aria-invalid", "true");

  await page.getByRole("button", { name: "Move contact 2 up" }).click();
  await expect(page.getByLabel("Work email 1")).toHaveValue("field@example.test");
  await expect(page.getByLabel("Work email 2")).toHaveValue("logistics@example.test");
  const firstContact = page.getByRole("group", { name: "Service locations 1" });
  await expect(firstContact.getByLabel("Service city 1")).toHaveValue("Kaohsiung");
  await expect(firstContact.getByLabel("Site access instructions 1")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await instructions().fill("Use the staffed gate on Ren'ai Road.");
  await expect(instructions()).not.toHaveAttribute("aria-invalid", "true");
  await firstContact.getByRole("button", { name: "Add service location" }).click();
  await firstContact.getByLabel("Service city 2").fill("Taichung");
  await firstContact.getByRole("button", { name: "Remove service location 2" }).click();
  await expect(firstContact.getByLabel("Service city 1")).toHaveValue("Kaohsiung");

  await saveDraft(page);
  await page.reload();
  await expect(instructions()).toHaveValue("Use the staffed gate on Ren'ai Road.");
  await page.getByRole("button", { name: "Review answers" }).click();
  const review = page.getByRole("dialog", { name: "Review your answers" });
  await expect(review.getByText("Kaohsiung", { exact: true })).toBeVisible();
  const confirm = review.getByRole("button", { name: "Confirm and submit" });
  await expect(confirm).toBeInViewport();
  await confirm.click();
  await expect(page.getByRole("heading", { name: "Registration received" })).toBeVisible();
});

test("opens the same saved draft in the other binding and keeps subsequent edits", async ({
  page,
}) => {
  const fromHookForm = applicantUrl.includes("rhf");
  const other = fromHookForm ? "TanStack Form" : "React Hook Form";
  const original = fromHookForm ? "React Hook Form" : "TanStack Form";
  await startDraft(page, "Binding switch vendor", "international");
  await addContact(page, 1, "shared@example.test");
  await page.getByLabel("Registration number").fill("TO-CLEAR");
  await saveDraft(page);

  await page.getByRole("link", { name: `Open in ${other}` }).click();
  await expect(page.getByRole("heading", { name: other, exact: true })).toBeVisible();
  await expect(page.getByLabel("Work email 1")).toHaveValue("shared@example.test");
  const registration = page.getByLabel("Registration number");
  await expect(registration).toHaveValue("TO-CLEAR");
  await registration.clear();
  await page.getByLabel("Work email 1").fill("updated@example.test");
  await saveDraft(page);

  await page.getByRole("link", { name: `Open in ${original}` }).click();
  await expect(page.getByRole("heading", { name: original, exact: true })).toBeVisible();
  await expect(registration).toHaveValue("");
  await expect(page.getByLabel("Work email 1")).toHaveValue("updated@example.test");
});

test("replays uploads and cleans expired files without touching other tenants", async ({
  request,
}) => {
  const uploadKey = crypto.randomUUID();
  const upload = (contents: Buffer, type = "text/plain") =>
    request.post("/api/uploads?name=evidence.txt", {
      data: contents,
      headers: { "Content-Type": type, "Idempotency-Key": uploadKey },
    });
  const contents = Buffer.from("Evidence for a request.");
  const responses = await Promise.all([upload(contents), upload(contents)]);
  for (const response of responses) expect(response.ok()).toBe(true);
  const [first, replay] = await Promise.all(responses.map((response) => response.json()));
  expect(replay).toEqual(first);
  expect((await upload(Buffer.from("Changed evidence"))).ok()).toBe(false);
  expect((await upload(contents, "application/pdf")).ok()).toBe(false);

  const pool = new Pool({ connectionString: process.env.STACK_TEST_DATABASE_URL });
  try {
    await pool.query(
      `UPDATE ${demoSchema}.upload SET expires_at = clock_timestamp() - interval '1 second' WHERE tenant_id = $1 AND id = $2`,
      [vendorTenant, first.id],
    );
    await pool.query(
      `INSERT INTO ${demoSchema}.upload (tenant_id, collector_id, id, filename, contents, expires_at)
       VALUES ('foreign-fixture', 'respondent', $1, 'other.txt', $2, clock_timestamp() - interval '1 second')`,
      [first.id, contents],
    );
    expect((await upload(contents)).ok()).toBe(false);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        `SELECT id FROM ${demoSchema}.upload WHERE tenant_id = $1 AND id = $2 FOR SHARE`,
        [vendorTenant, first.id],
      );
      expect(await pruneUploads(pool, vendorTenant)).toBe(0);
    } finally {
      try {
        await holder.query("ROLLBACK");
      } finally {
        holder.release();
      }
    }
    expect(await pruneUploads(pool, vendorTenant)).toBe(1);
    const remaining = await pool.query(`SELECT tenant_id FROM ${demoSchema}.upload WHERE id = $1`, [
      first.id,
    ]);
    expect(remaining.rows).toEqual([{ tenant_id: "foreign-fixture" }]);
  } finally {
    await pool.end();
  }
});

test("publishes a conditional field, keeps old drafts pinned, and records one review decision", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(applicantUrl);
  await page.getByRole("button", { name: "Save and continue" }).click();
  await expect(page.getByLabel("Legal company name")).toBeFocused();
  await expect(page.getByLabel("Legal company name")).toHaveAttribute("aria-invalid", "true");

  await startDraft(page, "Example Marine Systems", "international");
  await addContact(page, 1, "temporary@example.test");
  await page.getByRole("button", { name: "Remove contact 1" }).click();
  await expect(page.getByLabel("Work email 1")).toHaveCount(0);
  await addContact(page, 1, "orders@example.test");
  await addContact(page, 2, "billing@example.test");
  const primaryRole = page.getByLabel("Contact role 1");
  const secondaryRole = page.getByLabel("Contact role 2");
  await expect(primaryRole.locator('option[value="billing"]')).toHaveCount(0);
  await page.getByLabel("Handles billing 2").selectOption("true");
  await expect(secondaryRole.locator('option[value="billing"]')).toHaveCount(1);
  await expect(primaryRole.locator('option[value="billing"]')).toHaveCount(0);
  await secondaryRole.selectOption("billing");
  await saveDraft(page);

  const author = await context.newPage();
  await author.goto("/author.html");
  await author.getByLabel("Step", { exact: true }).selectOption("contacts");
  await author.getByLabel("Field label", { exact: true }).fill("Domestic supplier code");
  await author.getByLabel("Show when").selectOption("location");
  await author.getByLabel("Answer is").selectOption("domestic");
  await author.getByLabel("Required when visible").check();
  await author.getByRole("button", { name: "Add field and publish" }).click();
  await expect(author.getByRole("status")).toHaveText("Revision published.");

  await page.reload();
  await expect(page.getByRole("status")).toHaveText("Draft resumed.");
  await expect(page.getByLabel("Work email 1")).toHaveValue("orders@example.test");
  await expect(page.getByLabel("Work email 2")).toHaveValue("billing@example.test");
  await expect(secondaryRole).toHaveValue("billing");
  await expect(page.getByLabel("Domestic supplier code")).toHaveCount(0);
  await page.getByRole("button", { name: "Submit registration" }).click();
  await expect(page.getByLabel("Registration number")).toBeFocused();
  await page.getByLabel("Registration number").fill("830011");

  // Let the server commit, then lose the response at the transport boundary.
  let attempted = false;
  await page.route("**/api/submit", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { receipt: { status: string; replayed: boolean } };
    expect(body.receipt.status).toBe("finalized");
    if (!attempted) {
      attempted = true;
      await route.abort();
      return;
    }
    expect(body.receipt.replayed).toBe(true);
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Submit registration" }).click();
  await page.getByRole("button", { name: "Retry last request" }).click();
  await expect(page.getByRole("heading", { name: "Registration received" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Registration received" })).toBeVisible();

  const domestic = await context.newPage();
  await startDraft(domestic, "Example Local Supply", "domestic");
  await addContact(domestic, 1, "office@example.test");
  await expect(domestic.getByLabel("Registration number")).toHaveCount(0);
  await domestic.getByRole("button", { name: "Submit registration" }).click();
  await expect(domestic.getByLabel("Domestic supplier code")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await domestic.getByLabel("Domestic supplier code").fill("US-001");
  await domestic.getByRole("button", { name: "Submit registration" }).click();
  await expect(domestic.getByRole("heading", { name: "Registration received" })).toBeVisible();

  const reviewer = await context.newPage();
  await reviewer.goto("/review.html");
  await reviewer.getByRole("link", { name: "Example Marine Systems" }).click();
  await expect(reviewer.getByText("orders@example.test", { exact: true })).toBeVisible();
  await expect(reviewer.getByText("Domestic supplier code", { exact: true })).toHaveCount(0);

  const competitor = await context.newPage();
  await competitor.goto(reviewer.url());
  await expect(competitor.getByRole("button", { name: "Reject" })).toBeVisible();
  await Promise.all([
    reviewer.getByRole("button", { name: "Approve" }).click(),
    competitor.getByRole("button", { name: "Reject" }).click(),
  ]);
  const responseMessage = /^(Decision recorded|This review was already decided)\.$/;
  await expect(reviewer.getByRole("status")).toHaveText(responseMessage);
  await expect(competitor.getByRole("status")).toHaveText(responseMessage);
  const winner = await reviewer.locator(".review-state").textContent();
  await expect(competitor.locator(".review-state")).toHaveText(winner ?? "");
  const notices = await Promise.all([
    reviewer.getByRole("status").textContent(),
    competitor.getByRole("status").textContent(),
  ]);
  expect(notices.filter((notice) => notice === "Decision recorded.")).toHaveLength(1);

  const submissionId = new URL(reviewer.url()).searchParams.get("submission");
  const pool = new Pool({ connectionString: process.env.STACK_TEST_DATABASE_URL });
  try {
    const effects = await pool.query<{ decision: string }>(
      `SELECT decision FROM ${demoSchema}.delivery WHERE submission_id = $1`,
      [submissionId],
    );
    expect(effects.rows).toEqual([{ decision: winner?.toLowerCase() }]);
  } finally {
    await pool.end();
  }
});

test("reconciles concurrent edits and keeps a canceled conflict local", async ({
  page,
  context,
}) => {
  await startDraft(page, "Example Multi-tab", "international");
  const other = await context.newPage();
  await other.goto(page.url());
  await expect(other.getByLabel("Registration number")).toBeVisible();

  await addContact(other, 1, "team@example.test");
  await page.getByLabel("Registration number").fill("REMOTE-FIRST");
  await saveDraft(page);
  await other.getByRole("button", { name: "Save draft" }).click();
  await other.getByRole("button", { name: "Review latest draft" }).click();
  await expect(other.getByRole("status")).toHaveText(
    "Draft updated. Review and save your remaining edits.",
  );
  await expect(other.getByLabel("Registration number")).toHaveValue("REMOTE-FIRST");
  await expect(other.getByLabel("Work email 1")).toHaveValue("team@example.test");
  await saveDraft(other);

  await page.reload();
  await addContact(page, 2, "server@example.test");
  await addContact(other, 2, "local@example.test");
  await saveDraft(page);
  await other.getByRole("button", { name: "Save draft" }).click();
  await other.getByRole("button", { name: "Review latest draft" }).click();
  await expect(other.getByLabel("Work email 2")).toHaveValue("server@example.test");
  await expect(other.getByLabel("Work email 3")).toHaveValue("local@example.test");
  await saveDraft(other);

  await page.reload();
  await page.getByLabel("Registration number").fill("SERVER-VALUE");
  await saveDraft(page);
  await other.getByLabel("Registration number").fill("LOCAL-VALUE");
  await other.getByRole("button", { name: "Save draft" }).click();
  await other.getByRole("button", { name: "Review latest draft" }).click();

  const dialog = other.getByRole("dialog", { name: "Choose which edits to keep" });
  await expect(dialog.getByText("SERVER-VALUE", { exact: true })).toBeVisible();
  await expect(dialog.getByText("LOCAL-VALUE", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(other.getByLabel("Registration number")).toHaveValue("LOCAL-VALUE");

  await other.getByRole("button", { name: "Review latest draft" }).click();
  await dialog.getByRole("radio", { name: /Keep my edit/ }).check();
  await dialog.getByRole("button", { name: "Apply choices" }).click();
  await expect(other.getByRole("status")).toHaveText(
    "Draft updated. Review and save your remaining edits.",
  );
  await saveDraft(other);

  await page.reload();
  await expect(page.getByLabel("Registration number")).toHaveValue("LOCAL-VALUE");
  await expect(page.getByLabel("Work email 1")).toHaveValue("team@example.test");
});

test("shows current-step rules live and discards an older delayed preview", async ({
  page,
  context,
}) => {
  const author = await context.newPage();
  await author.goto("/author.html");
  await author.getByLabel("Step", { exact: true }).selectOption("company");
  await author.getByLabel("Field label", { exact: true }).fill("Local tax office");
  await author.getByLabel("Show when").selectOption("location");
  await author.getByLabel("Answer is").selectOption("domestic");
  await author.getByLabel("Required when visible").check();
  await author.getByRole("button", { name: "Add field and publish" }).click();
  await expect(author.getByRole("status")).toHaveText("Revision published.");

  await page.goto(applicantUrl);
  const location = page.getByLabel("Where is the company registered?");
  const taxOffice = page.getByLabel("Local tax office");
  await page.getByLabel("Legal company name").fill("Example Live Rules");
  await location.focus();
  await location.selectOption("domestic");
  await expect(taxOffice).toBeVisible();
  await expect(location).toBeFocused();
  await expect(taxOffice).toHaveAttribute("required", "");

  await taxOffice.fill("Office 12");
  await location.selectOption("international");
  await expect(taxOffice).toHaveCount(0);
  await location.selectOption("domestic");
  await expect(taxOffice).toHaveValue("Office 12");
  await location.selectOption("international");
  await expect(taxOffice).toHaveCount(0);

  let releasePreview!: () => void;
  let previewCaptured!: () => void;
  const release = new Promise<void>((resolve) => {
    releasePreview = resolve;
  });
  const captured = new Promise<void>((resolve) => {
    previewCaptured = resolve;
  });
  await page.route("**/api/preview", async (route) => {
    const body = route.request().postDataJSON() as { answers?: { location?: string } };
    if (body.answers?.location !== "domestic") {
      await route.continue();
      return;
    }

    const response = await route.fetch();
    previewCaptured();
    await release;
    await route.fulfill({ response });
  });

  await location.selectOption("domestic");
  await captured;
  try {
    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/api/preview")),
      location.selectOption("international"),
    ]);
    await expect(taxOffice).toHaveCount(0);
    const oldResponse = page.waitForResponse((response) => {
      if (!response.url().endsWith("/api/preview")) return false;
      const body = response.request().postDataJSON() as { answers?: { location?: string } };
      return body.answers?.location === "domestic";
    });
    releasePreview();
    await oldResponse;
    await expect(taxOffice).toHaveCount(0);
  } finally {
    releasePreview();
  }

  // The next explicit advance uses the current international answers.
  await page.getByRole("button", { name: "Save and continue" }).click();
  await expect(page.getByRole("heading", { name: "Company contacts" })).toBeVisible();
  await expect(page.getByLabel("Registration number")).toBeVisible();
});

test("requests and submits a linked correction on a newer revision", async ({ page, context }) => {
  await startDraft(page, "Example Correction", "international");
  await addContact(page, 1, "vendor@example.test");
  await page.getByLabel("Registration number").fill("OLD-123");
  const documentText = "Company registration proof.";
  const uploadKeys: string[] = [];
  await page.route("**/api/uploads?**", async (route) => {
    uploadKeys.push(route.request().headers()["idempotency-key"] ?? "");
    if (uploadKeys.length === 1) {
      const committed = await route.fetch();
      expect(committed.ok()).toBe(true);
      await route.abort();
      return;
    }
    await route.continue();
  });
  const [upload] = await Promise.all([
    page.waitForResponse((response) => response.url().includes("/api/uploads?") && response.ok()),
    page.getByLabel("Supporting document").setInputFiles({
      name: "registration.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(documentText),
    }),
  ]);
  expect(uploadKeys).toHaveLength(2);
  expect(uploadKeys[0]).toBeTruthy();
  expect(uploadKeys[1]).toBe(uploadKeys[0]);
  const { id: fileId } = (await upload.json()) as { id: string };
  await expect(page.getByText("registration.txt", { exact: true })).toBeVisible();
  await saveDraft(page);
  await page.reload();
  await expect(page.getByText("registration.txt", { exact: true })).toBeVisible();
  const draftId = new URL(page.url()).searchParams.get("draft");
  expect((await page.request.get(`/api/review/${draftId}/attachments/${fileId}`)).status()).toBe(
    404,
  );
  await page.getByRole("button", { name: "Submit registration" }).click();
  await expect(page.getByRole("heading", { name: "Registration received" })).toBeVisible();
  const originalId = new URL(page.url()).searchParams.get("draft");
  expect(originalId).toBeTruthy();
  const uploads = new Pool({ connectionString: process.env.STACK_TEST_DATABASE_URL });
  try {
    await uploads.query(
      `UPDATE ${demoSchema}.upload SET expires_at = clock_timestamp() - interval '1 second' WHERE tenant_id = $1 AND id = $2`,
      [vendorTenant, fileId],
    );
    expect(await pruneUploads(uploads, vendorTenant)).toBe(0);
  } finally {
    await uploads.end();
  }

  const publication = (await (await page.request.get("/api/form")).json()) as {
    ref: { id: string; revisionId: string };
  };
  const refused = await page.request.post("/api/submit", {
    data: {
      form: publication.ref,
      amendsSubmissionId: originalId,
      intent: "finalize",
      idempotencyKey: "premature-correction",
      answers: {
        company: "Example Correction",
        location: "international",
        registration: "UNREVIEWED",
        contacts: [{ id: "first", values: { email: "vendor@example.test" } }],
      },
    },
  });
  expect(await refused.json()).toMatchObject({
    kind: "rejected",
    problem: { code: "ACCEPTANCE_REFUSED", reason: "CORRECTION_NOT_REQUESTED" },
  });

  const reviewer = await context.newPage();
  await reviewer.goto("/review.html");
  await reviewer.getByRole("link", { name: "Example Correction" }).click();
  await reviewer.getByRole("button", { name: "Request correction" }).click();
  await expect(reviewer.locator(".review-state")).toHaveText("Correction requested");

  const author = await context.newPage();
  await author.goto("/author.html");
  await author.getByLabel("Step", { exact: true }).selectOption("contacts");
  await author.getByLabel("Field label", { exact: true }).fill("Correction reference");
  await author.getByLabel("Required when visible").check();
  await author.getByRole("button", { name: "Add field and publish" }).click();
  await expect(author.getByRole("status")).toHaveText("Revision published.");

  await page.reload();
  await page.getByRole("link", { name: "Correct registration" }).click();
  await expect(page.getByLabel("Legal company name")).toHaveValue("Example Correction");
  await page.getByRole("button", { name: "Save and continue" }).click();
  await expect(page.getByLabel("Registration number")).toHaveValue("OLD-123");
  await expect(page.getByLabel("Work email 1")).toHaveValue("vendor@example.test");
  await page.getByLabel("Registration number").fill("NEW-123");
  await page.getByLabel("Correction reference").fill("REF-1");
  await saveDraft(page);
  await page.reload();
  await expect(page.getByRole("status")).toHaveText("Draft resumed.");
  await expect(page.getByLabel("Registration number")).toHaveValue("NEW-123");
  await expect(page.getByLabel("Correction reference")).toHaveValue("REF-1");
  await page.getByRole("button", { name: "Submit correction" }).click();
  await expect(page.getByRole("heading", { name: "Correction received" })).toBeVisible();

  await reviewer.reload();
  await expect(reviewer.getByText("OLD-123", { exact: true })).toBeVisible();
  await expect(reviewer.getByText("Correction reference", { exact: true })).toHaveCount(0);
  await reviewer.getByRole("link", { name: "Corrected registration" }).click();
  await expect(reviewer.getByText("NEW-123", { exact: true })).toBeVisible();
  const downloadLink = reviewer.getByRole("link", { name: "registration.txt" });
  const downloadUrl = await downloadLink.getAttribute("href");
  if (!downloadUrl) throw new Error("Expected the claimed document link.");
  const download = await reviewer.request.get(downloadUrl);
  expect(download.ok()).toBe(true);
  expect(download.headers()["content-disposition"]).toBe('attachment; filename="registration.txt"');
  expect(await download.text()).toBe(documentText);
  await expect(reviewer.getByText("REF-1", { exact: true })).toBeVisible();
  await expect(reviewer.locator(".review-state")).toHaveText("Awaiting decision");
  await reviewer.getByRole("link", { name: "Original registration" }).click();
  await expect(reviewer.locator(".review-state")).toHaveText("Correction requested");
});

test("publishes layout order from the studio and displays it in a new registration", async ({
  page,
  context,
}) => {
  await page.goto("/author.html");
  await page.getByRole("button", { name: "Move Legal company name down" }).click();
  await page.getByRole("button", { name: "Publish layout" }).click();
  await expect(page.getByRole("status")).toHaveText("Revision published.");

  const registration = await context.newPage();
  await registration.goto(applicantUrl);
  const fields = registration
    .getByRole("form", { name: "Vendor registration" })
    .locator(".field label");
  await expect(fields.first()).toHaveText("Where is the company registered?");
});
