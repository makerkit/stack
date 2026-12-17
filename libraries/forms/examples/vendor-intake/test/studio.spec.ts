import { expect, test } from "@playwright/test";
import { createForms } from "@makerkit/forms";
import type { Definition, EditableForm } from "@makerkit/forms";
import { postgresFormsStore } from "@makerkit/forms-postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { Pool } from "pg";

test("authors, simulates and publishes a nested rule while preserving a respondent draft", async ({
  page,
  context,
}) => {
  const respondent = await context.newPage();
  await respondent.goto("/");
  await respondent.getByLabel("Legal company name").fill("Pinned Studio applicant");
  await respondent.getByLabel("Where is the company registered?").selectOption("domestic");
  await respondent.getByRole("button", { name: "Save and continue" }).click();
  await expect(respondent.getByRole("heading", { name: "Company contacts" })).toBeVisible();

  const original = (await (await page.request.get("/api/editor")).json()) as EditableForm;
  await page.goto("/studio.html");
  const outline = page.getByRole("complementary", { name: "Page outline and field palette" });
  await outline.getByRole("button", { name: "Company contacts", exact: true }).click();
  await page.getByRole("button", { name: "Service locations repeat", exact: true }).click();
  await outline.getByRole("button", { name: "Text", exact: true }).click();
  await page.getByLabel("Field label").fill("Gate code");
  await page.getByLabel("Show when").selectOption({ label: "On-site access needed" });
  await page.getByLabel("Answer is").selectOption({ label: "Yes" });
  await page.getByLabel("Required when visible").check();
  await page.getByRole("button", { name: "Apply settings" }).click();

  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.getByRole("region", { name: "Interactive preview" });
  await expect(preview.getByLabel("Gate code")).toHaveCount(0);
  await preview.getByLabel("On-site access needed").selectOption("true");
  await expect(preview.getByLabel("Gate code")).toHaveAttribute("aria-invalid", "true");
  await preview.getByLabel("On-site access needed").selectOption("false");
  await expect(preview.getByLabel("Gate code")).toHaveCount(0);

  await page.getByRole("button", { name: "Review and publish" }).click();
  await expect(page.getByRole("heading", { name: "Review publication" })).toBeVisible();
  let attempts = 0;
  await page.route("**/api/studio/publish", async (route) => {
    attempts += 1;
    const response = await route.fetch();
    if (attempts === 1) await route.abort();
    else await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Publish revision" }).click();
  await expect(page.getByRole("button", { name: "Retry publication" })).toBeVisible();
  await expect(page.getByLabel("Earlier revision access")).toBeDisabled();
  await page.getByRole("button", { name: "Retry publication" }).click();
  await expect(page.getByRole("status")).toHaveText("Revision published.");
  expect(attempts).toBe(2);

  await respondent.reload();
  await respondent.getByRole("button", { name: "Add contact" }).click();
  await respondent.getByRole("button", { name: "Add service location" }).click();
  await respondent.getByLabel("On-site access needed 1").selectOption("true");
  await expect(respondent.getByLabel("Site access instructions 1")).toBeVisible();
  await expect(respondent.getByLabel("Gate code 1")).toHaveCount(0);

  const latest = (await (await page.request.get("/api/editor")).json()) as EditableForm;
  expect(latest.definition).not.toEqual(original.definition);
  await page.unroute("**/api/studio/publish");
  await page.getByRole("button", { name: "History" }).click();
  const previous = page
    .getByRole("listitem")
    .filter({ hasText: `Version ${original.ref.version} ·` });
  await previous.getByRole("button", { name: "Restore as draft" }).click();
  await expect(page.getByRole("status")).toHaveText("Revision restored as a draft.");
  await page.getByRole("button", { name: "Review and publish" }).click();
  await page.getByRole("button", { name: "Publish revision" }).click();
  await expect(page.getByRole("status")).toHaveText("Revision published.");
});

test("edits page content and branches and moves display order independently", async ({ page }) => {
  await page.goto("/studio.html");
  await page.getByRole("button", { name: "Add page" }).click();
  await page.getByLabel("Page title").fill("Final checks");
  await page.getByRole("button", { name: "Apply page settings" }).click();
  await expect(page.getByRole("heading", { name: "Final checks" })).toBeVisible();
  await page.getByRole("button", { name: "Review and publish" }).click();
  await expect(page.getByRole("heading", { name: "Default route changes" })).toBeVisible();
  await expect(page.getByText("Finish form → Final checks", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();

  const outline = page.getByRole("complementary", { name: "Page outline and field palette" });
  await outline.getByRole("button", { name: "Company details", exact: true }).click();
  await page
    .getByRole("button", { name: "Legal company name text · Required", exact: true })
    .click();
  await page.getByRole("button", { name: "Move field down" }).click();
  const cards = page.locator(".studio-field-card");
  await expect(cards.first()).toContainText("Where is the company registered?");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(cards.first()).toContainText("Legal company name");

  await page.getByRole("button", { name: "Edit page settings" }).click();
  await page.getByRole("button", { name: "Add branch" }).click();
  await page.getByLabel("When field").selectOption({ label: "Where is the company registered?" });
  await page.getByLabel("Equals").selectOption({ label: "United States" });
  await page.getByLabel("Go to").selectOption({ label: "Final checks" });
  await page.getByRole("button", { name: "Apply branch" }).click();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.getByRole("region", { name: "Interactive preview" });
  await preview.getByLabel("Where is the company registered?").selectOption("domestic");
  await expect(preview.getByText("Branch checks: matched")).toBeVisible();
  await expect(preview.getByRole("listitem").filter({ hasText: "Company contacts" })).toHaveCount(
    0,
  );
  await expect(preview.getByRole("listitem").filter({ hasText: "Final checks" })).toBeVisible();
});

test("places palette items by drag and jumps from a blocked removal to the dependent field", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1600 });
  await page.goto("/studio.html");
  const outline = page.getByRole("complementary", { name: "Page outline and field palette" });
  await outline.getByRole("button", { name: "Company contacts", exact: true }).click();

  const dependent = page.getByRole("button", {
    name: "Registration number text · Required · Conditional",
    exact: true,
  });
  await outline.getByRole("button", { name: "Text", exact: true }).dragTo(dependent);
  const cards = page.locator(".studio-field-card");
  await expect(page.getByLabel("Field label")).toHaveValue("Text");
  const labels = await cards.locator("span").allTextContents();
  expect(labels.indexOf("Text")).toBe(labels.indexOf("Registration number") - 1);
  await expect(page.getByLabel("Field label")).toHaveValue("Text");

  await outline.getByRole("button", { name: "Company details", exact: true }).click();
  await page
    .getByRole("button", {
      name: "Where is the company registered? choice · Required",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: "Remove field" }).click();
  await expect(page.getByRole("status")).toHaveText("This field is used by other settings.");
  await page.getByRole("button", { name: "Open Registration number visibility rule" }).click();
  await expect(page.getByLabel("Field label")).toHaveValue("Registration number");
  await expect(page.getByLabel("Show when")).toBeFocused();
});

test("reviews competing author changes and recovers a lost save acknowledgement", async ({
  page,
  context,
}) => {
  const original = (await (await page.request.get("/api/editor")).json()) as EditableForm;
  const other = await context.newPage();

  for (const [candidate, label] of [
    [page, "My company name"],
    [other, "Other company name"],
  ] as const) {
    await candidate.goto("/studio.html");
    await candidate
      .getByRole("button", { name: "Legal company name text · Required", exact: true })
      .click();
    await candidate.getByLabel("Field label").fill(label);
    await candidate.getByRole("button", { name: "Apply settings" }).click();
  }

  await other.getByRole("button", { name: "Save draft" }).click();
  await expect(other.getByRole("status")).toHaveText("Draft saved.");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("heading", { name: "Review server draft" })).toBeVisible();
  await page.getByRole("button", { name: "Keep my working copy" }).click();
  await expect(
    page.getByRole("button", { name: "My company name text · Required", exact: true }),
  ).toBeVisible();

  await page.route("**/api/studio/save", async (route) => {
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await route.abort();
  });
  await page.route("**/api/studio", (route) => route.abort());
  await page.getByRole("button", { name: "Save draft" }).click();
  const checkDraft = page.getByRole("button", { name: "Check server draft" });
  await expect(checkDraft).toBeVisible();
  await expect(page.getByRole("button", { name: "Review and publish" })).toBeDisabled();
  await page.unroute("**/api/studio");
  await checkDraft.click();
  await expect(page.getByRole("status")).toHaveText("Draft saved.");
  await expect(page.getByRole("button", { name: "Save draft" })).toBeDisabled();

  const latest = (await (await page.request.get("/api/editor")).json()) as EditableForm;
  const restored = await page.request.post("/api/studio/restore", {
    data: { form: latest.ref, fromRevisionId: original.publishedRef?.revisionId },
  });
  expect(restored.ok()).toBe(true);
});

test("guards a reviewed first publication when the live head changes at the same editable version", async () => {
  const pool = new Pool({ connectionString: process.env.STACK_TEST_DATABASE_URL });
  try {
    const forms = createForms({
      store: postgresFormsStore(fromPg(pool), {
        tenantIdType: "text",
        schema: process.env.FIELDWORK_FORMS_SCHEMA ?? "forms",
      }),
      receiptSecret: "studio-guard-test-receipt-secret",
    }).forTenant("studio-publication-guard");
    const definition: Definition = {
      formatVersion: 2,
      steps: [{ id: "intro", fields: [], layout: [{ type: "heading", text: "Review" }] }],
    };
    const form = await forms.createForm({ key: "guarded", definition });
    const live = await forms.publish({ form, expectedPublishedRevisionId: null });
    expect((await forms.getEditableForm(form.id))?.ref.version).toBe(form.version);

    const request = { form, definition, publicationId: crypto.randomUUID() };
    await expect(
      forms.publishDefinition({
        ...request,
        expectedPublishedRevisionId: null,
      }),
    ).rejects.toMatchObject({ code: "STALE_REVISION" });

    const reviewed = { ...request, expectedPublishedRevisionId: live.ref.revisionId };
    const published = await forms.publishDefinition(reviewed);
    expect(published.ref.revisionId).toBe(request.publicationId);
    await expect(forms.publishDefinition(reviewed)).resolves.toMatchObject({ ref: published.ref });
  } finally {
    await pool.end();
  }
});

test("duplicates a page and edits an advanced compound condition without affecting the source", async ({
  page,
}) => {
  await page.goto("/studio.html");
  await page.getByRole("button", { name: "Duplicate page" }).click();
  await page.getByLabel("Page title").fill("Alternate supplier details");
  await page.getByRole("button", { name: "Apply page settings" }).click();
  await page
    .getByRole("button", {
      name: "Where is the company registered? choice · Required",
      exact: true,
    })
    .click();
  const settings = page.getByRole("complementary", { name: "Settings", exact: true });
  await settings.getByText("Advanced settings", { exact: true }).click();
  await settings.getByLabel("Field ID").fill("regionPreference");
  await settings.getByLabel("Visibility condition JSON").fill(
    JSON.stringify({
      op: "all",
      conditions: [
        { field: "company_copy", op: "present" },
        { field: "company_copy", equals: "Sample supplier" },
      ],
    }),
  );
  await settings.getByRole("button", { name: "Apply settings" }).click();
  await expect(settings.getByLabel("Field label")).toHaveValue("Where is the company registered?");

  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.getByRole("region", { name: "Interactive preview" });
  await expect(preview.getByLabel("Where is the company registered?")).toHaveCount(0);
  await preview.getByLabel("Legal company name").fill("Sample supplier");
  await expect(preview.getByLabel("Where is the company registered?")).toBeVisible();
});

test("builds a compound rule from two scopes and edits the route board", async ({ page }) => {
  await page.goto("/studio.html");
  const outline = page.getByRole("complementary", { name: "Page outline and field palette" });
  await outline.getByRole("button", { name: "Company contacts", exact: true }).click();
  await page
    .getByRole("button", { name: "Site access instructions text · Conditional", exact: true })
    .click();
  await page.getByRole("button", { name: "Build visibility rule" }).click();
  const condition = page.getByRole("region", { name: "Condition builder" });
  const first = condition.getByRole("group", { name: "Condition 1" });
  await first.getByLabel("Answer source").selectOption({ label: "On-site access needed" });
  await first.getByLabel("Operator").selectOption("equals");
  await first.getByLabel("Value").selectOption({ label: "Yes" });
  await condition.getByRole("button", { name: "Add condition" }).click();
  const second = condition.getByRole("group", { name: "Condition 2" });
  await second
    .getByLabel("Answer source")
    .selectOption({ label: "Where is the company registered? · Earlier form answer" });
  await second.getByLabel("Operator").selectOption("equals");
  await second.getByLabel("Value").selectOption({ label: "United States" });
  await condition.getByRole("button", { name: "Use condition" }).click();
  await page.getByRole("button", { name: "Apply settings" }).click();
  await expect(page.getByRole("button", { name: "Save draft", exact: true })).toBeEnabled();

  await page.getByRole("button", { name: "Routes", exact: true }).click();
  const board = page.getByRole("region", { name: "Form routes" });
  await expect(board.getByText("Otherwise").first()).toBeVisible();
  await board.getByRole("button", { name: /Company details/ }).click();
  const route = page.getByRole("complementary", { name: "Route settings" });
  await route.getByLabel("Page title").fill("Unapplied overview");
  await expect(route.getByRole("button", { name: "Add branch" })).toBeDisabled();
  await route.getByRole("button", { name: "Discard unapplied settings" }).click();
  await expect(route.getByLabel("Page title")).toHaveValue("Company details");
  await route.getByRole("button", { name: "Add branch" }).click();
  await route.getByLabel("When field").selectOption({ label: "Where is the company registered?" });
  await route.getByLabel("Equals").selectOption({ label: "Outside the United States" });
  await expect(route.getByLabel("Page title")).toBeDisabled();
  await route.getByRole("button", { name: "Apply branch" }).click();
  await expect(board.getByText("location equals international")).toBeVisible();
  await board.getByRole("button", { name: "Test selected route" }).click();
  const preview = page.getByRole("region", { name: "Interactive preview" });
  await preview.getByLabel("Where is the company registered?").selectOption("domestic");
  await outline.getByRole("button", { name: "Company contacts", exact: true }).click();
  await expect(preview.getByLabel("Site access instructions")).toHaveCount(0);
  await preview.getByLabel("On-site access needed").selectOption("true");
  await expect(preview.getByLabel("Site access instructions")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(
    preview
      .getByRole("region", { name: "Field decisions" })
      .getByText("Shown and required", { exact: false }),
  ).toBeVisible();
  const scenarios = page.getByRole("complementary", { name: "Preview scenarios" });
  await expect(scenarios.getByRole("button", { name: /Scenario 1/ })).toContainText(
    "Company contacts",
  );
  await scenarios.getByRole("button", { name: "Duplicate scenario" }).click();
  await outline.getByRole("button", { name: "Company details", exact: true }).click();
  await preview.getByLabel("Where is the company registered?").selectOption("international");
  await expect(scenarios.getByRole("button", { name: /Scenario 2/ })).not.toContainText(
    "Company contacts",
  );
  await scenarios.getByRole("button", { name: /Scenario 1/ }).click();
  await expect(preview.getByLabel("Where is the company registered?")).toHaveValue("domestic");
});

test("retains independent scenarios when the author renames a repeat field and undoes it", async ({
  page,
}) => {
  await page.goto("/studio.html");
  const outline = page.getByRole("complementary", { name: "Page outline and field palette" });
  await outline.getByRole("button", { name: "Company contacts", exact: true }).click();
  await page.getByRole("button", { name: "Preview", exact: true }).click();

  const preview = page.getByRole("region", { name: "Interactive preview" });
  await preview.getByLabel("On-site access needed").selectOption("true");
  await preview.getByLabel("Site access instructions").fill("North gate");
  const scenarios = page.getByRole("complementary", { name: "Preview scenarios" });
  await scenarios.getByRole("button", { name: "Duplicate scenario" }).click();
  await preview.getByLabel("Site access instructions").fill("South gate");

  await page.getByRole("button", { name: "Build", exact: true }).click();
  await page.getByRole("button", { name: "On-site access needed boolean", exact: true }).click();
  const settings = page.getByRole("complementary", { name: "Settings", exact: true });
  await settings.getByText("Advanced settings", { exact: true }).click();
  await settings.getByLabel("Field ID").fill("siteAccess");
  await settings.getByRole("button", { name: "Apply settings" }).click();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(preview.getByLabel("On-site access needed")).toHaveValue("true");
  await expect(preview.getByLabel("Site access instructions")).toHaveValue("South gate");
  await scenarios.getByRole("button", { name: /Scenario 1/ }).click();
  await expect(preview.getByLabel("Site access instructions")).toHaveValue("North gate");

  await page.getByRole("button", { name: "Build", exact: true }).click();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(preview.getByLabel("Site access instructions")).toHaveValue("North gate");
  await preview.getByRole("button", { name: "Add sample Service locations row" }).click();
  await expect(preview.getByLabel("Service city")).toHaveCount(2);
});

test("simulates completion without submitting a vendor registration", async ({ page, request }) => {
  await page.goto("/studio.html");
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.getByRole("region", { name: "Interactive preview" });
  const simulation = page.getByRole("region", { name: "Simulated completion" });
  await simulation.getByRole("button", { name: "Check completion" }).click();
  await expect(simulation.getByText("required · company")).toBeVisible();
  await preview.getByLabel("Legal company name").fill("Sample only");
  await preview.getByLabel("Where is the company registered?").selectOption("domestic");
  await page
    .getByRole("complementary", { name: "Page outline and field palette" })
    .getByRole("button", { name: "Company contacts", exact: true })
    .click();
  await preview.getByLabel("Work email").fill("sample@example.test");
  await preview.getByLabel("Service city").fill("Kaohsiung");
  await simulation.getByRole("button", { name: "Check completion" }).click();
  await expect(simulation.getByRole("region", { name: "Completion result" })).toContainText(
    "Answers are complete.",
  );
  const response = await request.get("/api/review");
  expect(JSON.stringify(await response.json())).not.toContain("Sample only");
});

test("renames a choice ID and preserves its selected sample and visibility dependents", async ({
  page,
}) => {
  await page.goto("/studio.html");
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.getByRole("region", { name: "Interactive preview" });
  await preview.getByLabel("Where is the company registered?").selectOption("international");

  await page.getByRole("button", { name: "Build", exact: true }).click();
  await page
    .getByRole("button", {
      name: "Where is the company registered? choice · Required",
      exact: true,
    })
    .click();
  await page.getByText("Option 2 identifier", { exact: true }).click();
  await page.getByLabel("Option 2 ID").fill("global");
  await page.getByRole("button", { name: "Apply settings" }).click();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(preview.getByLabel("Where is the company registered?")).toHaveValue("global");
  await page
    .getByRole("complementary", { name: "Page outline and field palette" })
    .getByRole("button", { name: "Company contacts", exact: true })
    .click();
  await expect(preview.getByLabel("Registration number")).toBeVisible();
});

test("runs authoring commands, undo, and conditional preview in the plain DOM editor", async ({
  page,
}) => {
  await page.goto("/author.html");
  await page.getByLabel("Step", { exact: true }).selectOption({ label: "Company contacts" });
  const layout = page.getByRole("list", { name: "Fields on this step" });
  const preview = page.getByRole("list", { name: "Visible draft fields" });
  await expect(preview.getByText("Registration number", { exact: true })).toHaveCount(0);
  await page.getByLabel("Sample company location").selectOption("international");
  await expect(preview.getByText("Registration number", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Move Company contacts down" }).click();
  await expect(layout.getByRole("listitem").first()).toContainText("Registration number");
  await page.getByRole("button", { name: "Undo layout" }).click();
  await expect(layout.getByRole("listitem").first()).toContainText("Company contacts");
  await expect(page.getByRole("button", { name: "Publish layout" })).toBeDisabled();
});

test("inserts a usable choice field and adds an option with the settings inspector", async ({
  page,
}) => {
  await page.goto("/studio.html");
  const palette = page.getByRole("complementary", { name: "Page outline and field palette" });
  await palette.getByRole("button", { name: "Single choice", exact: true }).click();
  await expect(page.getByLabel("Option 1", { exact: true })).toHaveValue("Option 1");
  await expect(page.getByLabel("Option 2", { exact: true })).toHaveValue("Option 2");
  await expect(page.getByRole("button", { name: "Remove option 1" })).toBeDisabled();
  await page.getByRole("button", { name: "Add option", exact: true }).click();
  await page.getByLabel("Option 3", { exact: true }).fill("Partner referral");
  await page.getByRole("button", { name: "Apply settings" }).click();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.getByRole("region", { name: "Interactive preview" });
  await preview.getByLabel("Single choice").selectOption({ label: "Partner referral" });
  await expect(preview.getByLabel("Single choice").locator("option:checked")).toHaveText(
    "Partner referral",
  );
});
