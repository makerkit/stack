# Fieldwork vendor intake

Fieldwork is a vendor registration, form studio, and review inbox backed by PostgreSQL. The applicant has TanStack Form and React Hook Form bindings for the same controls. Both use the Makerkit Forms client for the response lifecycle. The example uses one synthetic tenant and respondent. Use a disposable database and keep the dev server on loopback.

## Run the example

Run the commands from `libraries/forms`. `docker compose up -d` there starts PostgreSQL 18 with the `forms` database these URLs name.

```sh
docker compose up -d
pnpm exec vp run -r build
STACK_TEST_DATABASE_URL=postgres://forms:forms@localhost:5432/forms \
  pnpm --filter @makerkit/forms-example-vendor-intake dev
```

Open the registration in [TanStack Form](http://127.0.0.1:4175/) or [React Hook Form](http://127.0.0.1:4175/?binding=rhf). Use the switch in the registration sidebar to reopen the same saved draft in the other binding. Save pending edits before switching.

## Register as a vendor

Choose **Outside the United States** to reveal the registration number, add two contacts, then save. Under one contact, add a service location and set **On-site access needed** to **Yes**. Try to submit with the access instructions empty. Move the contact up to see the error follow the same service location. You can attach an optional PDF or plain-text supporting document up to 256 KiB. Reload the page to resume the saved draft. An incomplete submission highlights the affected field and finalization shows a confirmation after commit.

Choose **Review answers** to read the normalized registration before submitting. **Confirm and submit** binds the final write to that preview. If another tab changes the draft, review the latest answers before confirming again.

## Recover from a draft conflict

To try conflict recovery, open the saved draft URL in two tabs. Change the registration number in one tab and add a contact in the other. Save the number first, then save from the contact tab and choose **Review latest draft** to combine both edits. Change the same field in both tabs to see the two values and choose which to keep. Canceling leaves your local edits in place.

## Build and publish forms

Open [Fieldwork Studio](http://127.0.0.1:4175/studio.html) to build and reorder pages, drag fields into a page or repeat group, and configure rules. Use **Routes** to inspect branch priority and fallthrough and edit the selected page. In **Preview**, duplicate a scenario and change one answer to see its route and field decisions alongside the first scenario. Scenarios stay available across Build, Routes, and Preview. Add sample repeat rows, or use **Check completion** to simulate final validation and any private scores or outcome. Review the changes and choose how earlier revisions accept submissions before publishing. **History** lists published revisions and lets you restore one as a draft. If another author saved a newer draft, the server-draft review shows how it differs from your working copy and lets you choose which definition to keep. The Studio uses the same service and respondent runtime as registration.

The [DOM authoring example](http://127.0.0.1:4175/author.html) exercises the same framework-free command API from a smaller interface. Open it while a draft is in progress. Add a text field to the contact step. Under **Show when**, choose the earlier company location question and select **United States**. Check **Required when visible** and publish. A fresh domestic registration requires the new answer. An international registration hides it, and a saved draft continues against its original revision.

Use the up and down actions in **Form outline** and publish the layout to reorder the controls. The SDK preserves the evaluation order of the rules.

## Review registrations

Open [the local reviewer inbox](http://127.0.0.1:4175/review.html) after submitting. Open a registration to see the answers and field labels from its pinned revision. Approve it, reject it, or request a correction. After requesting a correction, reload the vendor's confirmation page and follow **Correct registration**. The corrected response opens against the latest publication and gets its own review task, with links between the original and corrected responses. Vendors can save correction drafts and resume them against the same revision.

Finalization adds a review task in the same PostgreSQL transaction. The reviewer action records one decision and one entry in the application-owned delivery table. A production app can replace that table with its own outbox integration and supply its own authenticated reviewer identity.

## How the example is built

The example uses the node-postgres adapter and real HTTP routes for previews, submissions, and publication. The renderer follows the published layout and the server's active steps and fields for the input types used in this example. The author screen adds and edits text fields on existing steps. It supports visibility rules based on one earlier choice or yes/no answer, including an earlier field on the same step. The renderer refreshes visibility and choices as respondents edit and preserves focus when the current layout changes. The [reference workflow tests](../../docs/reference-workflows.md#vendor-onboarding-and-review) cover attachment verification, correction requests, and concurrent reviewer decisions.

The local example stores file bytes in PostgreSQL so the upload and review download can run without cloud storage. Upload retries reuse the same key and receive the same file ID while the upload exists and is usable. The server checks the byte limit, PDF header, and text encoding. Finalization claims the file in the same transaction, after checking tenant and collector ownership. The reviewer download resolves the claim for the selected response.

Search **Fulfillment partner** for “Harbor” to try a lookup backed by an application table. The endpoint uses the example's tenant and collector. A draft resumes with the current selectable label. Finalization verifies the partner and saves its label in the same transaction so reviewers see the original label even after the catalog changes. Erasing the response removes its label snapshot through the example's foreign key.

An unclaimed upload expires after one day. An expired file on a saved draft must be uploaded again before finalization. The cleanup function `pruneUploads(pool, tenantId)` deletes at most 100 expired, unclaimed files per run, skips rows locked by a submission, and retains files while any submission claims them. Schedule it from the host. A production adapter supplies authenticated routes, private object storage, and malware scanning.

## What each binding owns

Both bindings use the same renderer, input widgets, and application controller. Edits go to `session.setAnswerAt()` with stable row IDs, and the repeat operations go to `session.editRepeat()`. The renderer uses `resolveFormFieldName()` and `mapFormIssues()` with the binding's notation to register controls and route server errors. It reapplies stored issues against the current order after a row moves.

The shared controller uses `createFormProgress()` for live previews and branch changes. Both bindings initialize from the hydration snapshot and call their own reset method after a successful rebase. Regular previews and saves preserve local interaction state.

| Concern            | TanStack Form                                                                                                  | React Hook Form                                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Input registration | `form.Field` and bracket-indexed names                                                                         | `useController` and dotted names under `answers` to keep authored fields out of RHF's global error namespace                                                                     |
| Cleared values     | Pass `undefined` through                                                                                       | Convert a cleared SDK answer to `null` for a controlled input. The SDK still receives `undefined`.                                                                               |
| Repeat editing     | Array-mode fields use persisted row IDs as React keys. Append reads the latest array with a functional update. | `useFieldArray` uses its own render keys alongside persisted row IDs. A nested array hook remounts when its indexed name changes.                                                |
| Server errors      | Populate `onServer` through `setErrorMap()` and clear the field's external error on edit.                      | Call `setError()` with dotted paths. Store a list-level error at the list's `.root` slot and clear previous server errors before the next submit so RHF lets the SDK revalidate. |

Fieldwork owns control selection, accessibility and focus, navigation buttons, validation messages, attachments, and review behavior. The two adapters stay in the example, and the SDK contracts and dependencies are shared.

## Run the browser checks

Playwright starts and stops the local example, so stop your own dev server first. The React Hook Form run uses a second database, which the `createdb` command creates once.

```sh
pnpm exec vp run -r build
pnpm --filter @makerkit/forms-example-vendor-intake exec playwright install chromium
STACK_TEST_DATABASE_URL=postgres://forms:forms@localhost:5432/forms \
  pnpm --filter @makerkit/forms-example-vendor-intake test:browser
docker compose exec postgres createdb -U forms fieldwork_rhf
FIELDWORK_BINDING=rhf STACK_TEST_DATABASE_URL=postgres://forms:forms@localhost:5432/fieldwork_rhf \
  pnpm --filter @makerkit/forms-example-vendor-intake test:browser
```

The dev server installs Forms into the `forms` schema and its demo tables into `vendor_demo`, or into `FIELDWORK_FORMS_SCHEMA` and `FIELDWORK_DEMO_SCHEMA` when set. The browser tests set both to schemas unique to each run, `forms_e2e_run_<id>` and `vendor_demo_e2e_run_<id>`, and drop only those afterwards, so they neither meet nor remove a development install in the same database. Each run holds a PostgreSQL advisory lock on its schemas on a dedicated connection until its process exits, so the `--ui` mode keeps it across repeated global setups. When a run ends without its teardown, for example because the dev server failed to start or the run was interrupted, the next run drops the schemas whose lock no one holds. It never touches another name, or a run that keeps its lock connection, however long that run lasts. A run that loses the connection stops with an error rather than continue unprotected. `test:browser:rerun` checks that a repeated global setup, as the `--ui` mode runs it, keeps the run's lock and schemas. Run it after the suite, not beside it, because it starts its own dev server.

To use a Chromium build other than the one this Playwright version installs, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to its executable instead of running `playwright install chromium`.

The suite covers conditional publication, pinned draft resume, a lost response after commit, competing reviewer decisions, two-tab draft reconciliation, correction requests, and a nested conditional error that follows a row through reordering, and reopening a saved draft in the other binding. The PostgreSQL CI job runs the suite against both bindings in separate databases.

## Formstack customer workflow example

[Northbank Funding Desk](funding/README.md) reproduces a documented professional-development funding workflow using Forms and the separate Approvals SDK.
