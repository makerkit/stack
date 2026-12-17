# Collect one question at a time

Start with a [published revision and a collector transport](collecting.md#use-the-browser-sdk).
A step owns the rules for routing, validation and checkpoints. A screen controls which
questions appear together. A single step can hold an entire questionnaire.

## Define the questions

```ts
import { createCustomFields, defineForm, questions, surveyFields } from "@makerkit/forms-core";

const registry = createCustomFields(surveyFields);
const priorities = [
  { id: "time", label: "Faster delivery" },
  { id: "cost", label: "Lower cost" },
  { id: "quality", label: "Better quality" },
] as const;

const survey = defineForm(
  {
    formatVersion: 2,
    steps: [
      {
        id: "contact",
        fields: [
          { type: "text", id: "name", label: "Your name" },
          { type: "email", id: "email", label: "Work email", required: true },
        ],
      },
      {
        id: "feedback",
        fields: [
          questions.nps({ id: "recommend", label: "Would you recommend us?" }),
          questions.ranking(
            { id: "top", label: "Rank your top two", required: true },
            { options: priorities, count: 2 },
          ),
          questions.matrix(
            { id: "ratings", label: "How did we do?" },
            {
              rows: priorities,
              columns: [
                { id: "poor", label: "Poor" },
                { id: "good", label: "Good" },
              ],
            },
          ),
        ],
      },
    ],
  },
  registry,
);
```

Register `customFields: surveyFields` in `createForms` before publishing. Use the
same extension versions when resuming older revisions. Local evaluators and partial
draft planners take the registry returned by `createCustomFields`.

| Question              | Answer and validation                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ranking               | `{ type: "custom", value: ["quality", "time"] }`. Distinct option IDs in respondent order. The final count defaults to all options.                          |
| Matrix                | `{ type: "custom", value: { time: "good", cost: "poor", quality: "good" } }`. One column ID per row.                                                         |
| NPS and opinion scale | An integer from 0 to 10 for `nps`, or within the bounds of `opinionScale(header, min, max)`.                                                                 |
| Picture choice        | Add `image: { assetId: "forest", alt: "Pine forest" }` to a choice option. The answer stays an option ID. Your app resolves the asset.                       |
| Consent and signature | `consent` requires true. `signature` accepts a single attachment reference. The host owns wording, capture, file verification and any evidence requirements. |

Rankings and matrices accept partial answers in drafts. Clear an optional answer
to omit it. Once present, the answer must be complete to advance or finalize.
Use ordinary fields for contact and address details and group them below.

## Open the journey

Use the publication returned by the server and keep the same seed when resuming
an attempt. Here `transport` is a [collector client](../../packages/client/README.md)
with preview support. Supply `parameters` as URLSearchParams or a record of strings
and string arrays.

```ts
import type { FetchCollectorClient } from "@makerkit/forms-client";
import { createFormJourney, createFormSession } from "@makerkit/forms-client";
import { compileFormText, parseFormPrefill } from "@makerkit/forms-core";

async function openSurvey(
  transport: FetchCollectorClient,
  key: string,
  parameters: URLSearchParams | Record<string, string | string[]>,
  attemptSeed: string,
) {
  const result = await transport.publication({ key });
  if (result.kind !== "ok" || !result.value) return result;
  const publication = result.value;

  const prefill = parseFormPrefill(publication.definition, parameters, ["name"]);
  const session = createFormSession({
    publication,
    transport,
    initial: { form: publication.ref, answers: prefill.ok ? prefill.value : {} },
  });
  const journey = createFormJourney({
    publication,
    session,
    groups: [["name", "email"]],
    randomize: { seed: attemptSeed, steps: ["feedback"] },
  });
  const greeting = compileFormText(publication.definition, "Thanks, {{name|there}}");
  const initial = await journey.refresh();
  return { kind: "opened" as const, journey, session, greeting, initial };
}
```

Only allow prefill for editable, untrusted starting values. Repeated parameters
are supported for multi-choice. Consent, files, lookups, guarded option lists,
custom fields, calculations and repeat groups are excluded. Use
`readHiddenFields` for explicitly bound hidden values and resolve trusted context
on the server. Apply prefill only to a new attempt.

- Call `session.setAnswer` or `session.clearAnswer`, then await `journey.next()`.
  Use `refresh()` to update conditional questions on the same screen. The snapshot
  returns null after an edit until a fresh evaluation succeeds.
- A `ready` result includes the current screen, route, one-based position, total
  and backtracking history. Group consecutive fields in a step. The first field
  ID identifies the group. A standalone text step uses `step:<stepId>`.
- `previous()` and `goTo(screenId)` support backtracking. Forward navigation
  stops at the first invalid question. Step checks run on exit. On `blocked`,
  use the returned snapshot and issues. Ignore `obsolete` responses. Handle
  `rejected` and `unavailable` before retrying.
- `end` means the preview accepts the answers. Call `session.finalize()`
  explicitly and check its receipt. Use `lastInStep` to identify a boundary
  for an authored [checkpoint](collecting.md#capture-a-partial-submission-at-a-checkpoint).
- To resume, [load the saved submission](collecting.md#save-resume-and-finalize-a-draft)
  and its pinned publication. Set `startAt: "first-incomplete"` to start at the
  first screen with validation issues, or the last screen if all are valid.

Server previews are the default. For a context-free form, pass
`evaluation: "local", customFields: registry` to the journey to evaluate in memory.
Randomization reorders questions within selected steps while respecting field
dependencies. Supply `randomize.choices` with choice field IDs to shuffle their
visible options. Neither setting changes the stored definition or branch order.
The format allows 100 steps, 100 top-level fields and 500 expanded answer slots.
Deployment limits can be lower.

## Personalize and translate

On a later screen, call `journey.recall(greeting.value)` after checking
`greeting.ok`. For code-authored forms use
`compileFormText(survey, ["Thanks, ", { field: "name", fallback: "there" }])`
to type-check references. Hidden, invalid, missing and future answers use the
fallback. Choices resolve to labels and calculations use the evaluated result.
Pass a formatter as the second argument to `recall` for locale-specific text.
Treat the result as plain text. File IDs, lookups, repeat groups and private
context are unavailable.

Extract copy with `collectFormMessages(publication.definition)`. Apply a partial
dictionary with `localizeForm(publication.definition, messages, registry)` and
check the result before using its definition for display and recall. Missing
translations use authored copy. Keep the original publication reference.
Your application selects the locale and stores dictionaries per revision.

## Measure visits

Subscribe with `journey.subscribeEvents(listener)`. Call `journey.recordView()`
only when the screen becomes visible, including after a conditional change.
Repeated calls keep existing timers. Events identify the publication, step and
screen or question. They omit answer values. Forward navigation distinguishes
answered questions from skips. Backtracking and leaving report time spent without
claiming an answer. Call `journey.leave()` on exit to stop timing and invalidate
pending navigation.

Use `session.recordImpression()` for impressions and committed finalization
receipts for completions. Deduplicate retries by submission ID. The application
owns attribution, storage, the inactivity threshold for abandonment, and any
delivery or access policy. For response limits, use the built-in
[single-response and capacity policies](collecting.md#allow-one-response-per-collector).
