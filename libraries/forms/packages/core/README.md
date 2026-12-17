# @makerkit/forms-core

Framework-independent validation for versioned form definitions and their answers. It covers every field type (`text`, `number`, `boolean`, `choice`, `multi_choice`, `decimal`, `email`, `url`, `date`, `time`, `rating`, `attachment`, `lookup`, `multi_lookup`, `calculated`, `calculated_decimal`, `repeat` groups, and registered `custom` fields), conditional fields, branching steps, and calculations. See the [workspace guide](../../README.md) for collection and persistence.

[Collect one question at a time](../../docs/recipes/conversational.md) covers survey questions, navigation, answer recall, translation, prefill and question events.

The package has no dependencies and does no I/O, so the same checks run on a server, in a browser preview, or in a form builder. Functions that validate return `{ ok: true, value }` or `{ ok: false, issues }` instead of throwing.

```ts
import {
  defineForm,
  evaluateProgress,
  formatIssue,
  validateFinalAnswers,
} from "@makerkit/forms-core";

const contact = defineForm({
  formatVersion: 1,
  fields: [
    { id: "email", label: "Work email", type: "email", required: true },
    {
      id: "topic",
      label: "Topic",
      type: "choice",
      options: [
        { id: "support", label: "Support" },
        { id: "sales", label: "Sales" },
      ],
    },
  ],
});

const checked = validateFinalAnswers(contact, { topic: "sales" });
if (!checked.ok) {
  for (const issue of checked.issues) console.log(issue.path, issue.code, formatIssue(issue));
  // ["email"] "required" "This field is required."
}

const progress = evaluateProgress(contact, { email: "alex@example.com" });
console.log(progress.complete); // true
```

For custom fields, call `createCustomFields(extensions)` and pass the registry to definition validation, answer validation, and progress evaluation. Definition validation without a registry checks the stored data shape. Answer validation reports an issue when a pinned extension is unavailable. Progress evaluation throws `CustomFieldConfigurationError` when a form's custom field configuration cannot be validated.

## Check capacity before publication

Use `analyzeDefinition(input, { limits, maxBodyBytes, customFields })` for an authoring report. It separates validation issues, limit violations and advisory warnings. Violations include the resource, path, required count and limit. Metrics are available for structurally valid definitions, including those above a deployment limit.

- `fields` counts top-level fields. `fieldDefinitions` includes nested fields. `answerSlots` multiplies row leaves, including calculated outputs retained at finalization, by every enclosing repeat maximum. Ten fields in fifty rows use all 500 slots.
- Formula and condition limits apply per tree. Metrics sum nodes across trees. Dependency depth counts the longest chain of field references in edges.
- Route warnings flag provably unreachable steps and branches after complementary presence tests, and outcomes with no references. Other comparisons can be unresolved when an answer is missing.
- `textCapacityBytes` measures ASCII text capacity across expanded text fields. It omits command metadata, other answer types, escaping and multibyte costs. Use it for planning. Enforce actual request sizes at the HTTP boundary.

`FORMS_LIMITS` holds the format ceilings. `createFormsLimits(overrides)` accepts positive integers up to those ceilings and freezes a copy. Pass the same overrides to `createForms({ ...options, limits })` to enforce them when creating, editing, restoring or publishing a definition. Reads, retries of successful publications and submissions to existing revisions keep their previous behavior.
