import type { Issue } from "./fields.ts";

/**
 * Messages keyed by `Issue.code`, or by `code:reason` to word one known reason
 * differently. A message may be a function of the issue for path-aware wording.
 */
export type IssueMessages = Readonly<
  Partial<Record<Issue["code"] | `${Issue["code"]}:${string}`, string | ((issue: Issue) => string)>>
>;

const englishMessages = {
  invalid: "This value is not valid.",
  "invalid:too_few_options": "A choice needs at least two options.",
  "invalid:too_many_options": "This choice has too many options.",
  "invalid:unknown_field_reference":
    "This rule refers to a field that does not exist or is not defined earlier in the form.",
  duplicate: "This ID is already used.",
  unknown_field: "This field is not part of the form.",
  invalid_type: "This value has the wrong type.",
  invalid_choice: "Choose one of the listed options.",
  invalid_attachment: "This file is not a valid upload.",
  invalid_lookup: "Choose a valid record.",
  too_many_files: "Too many files are attached.",
  too_few_files: "Attach more files.",
  invalid_format: "This value is not in the expected format.",
  too_many_selections: "Too many options are selected.",
  too_few_selections: "Select more options.",
  invalid_decimal: "Enter a valid number.",
  invalid_custom_value: "This value is not valid.",
  unsupported_extension: "This field type is not supported here.",
  extension_failed: "This field could not be checked.",
  required: "This field is required.",
  too_long: "This value is too long.",
  too_short: "This value is too short.",
  out_of_range: "This value is out of range.",
  not_integer: "Enter a whole number.",
  must_be_true: "This must be accepted.",
  too_few_items: "Add more items.",
  too_many_items: "Too many items are added.",
  read_only: "This field cannot be changed.",
  checkpoint_unavailable: "This step is no longer available.",
  check_failed: "This step's answers do not pass its checks.",
  calculation_incomplete: "This value cannot be calculated yet.",
  calculation_out_of_range: "The calculated value is out of range.",
} as const satisfies IssueMessages & Readonly<Record<Issue["code"], string>>;

/**
 * Words an issue for people, in English unless `messages` overrides it. A `code:reason`
 * message wins over the plain `code` message. Unknown codes fall back to `invalid`.
 */
export function formatIssue(issue: Issue, messages: IssueMessages = {}): string {
  const keys =
    issue.reason === undefined
      ? [issue.code]
      : ([`${issue.code}:${issue.reason}`, issue.code] as const);

  for (const key of keys) {
    const message = messages[key] ?? (englishMessages as IssueMessages)[key];
    if (message !== undefined) return typeof message === "string" ? message : message(issue);
  }
  return englishMessages.invalid;
}
