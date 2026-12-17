import type { Answers, AnswerValue, Definition, FlowField } from "@makerkit/forms";
import { asItems, stepTitle } from "./fields.ts";

export interface AnswerSummaryOptions {
  readonly definition: Definition;
  readonly answers: Answers;
  lookupLabel(id: string): string;
  attachment(id: string): Node;
}

function entry(field: FlowField, value: AnswerValue, options: AnswerSummaryOptions): HTMLElement {
  const group = document.createElement("div");
  const label = document.createElement("dt");
  label.textContent = field.label;
  const answer = document.createElement("dd");

  if (field.type === "repeat") {
    for (const row of asItems(value)) {
      const list = document.createElement("dl");
      appendFields(list, field.fields, row.values, options);
      answer.append(list);
    }
  } else if (field.type === "attachment" && Array.isArray(value)) {
    for (const id of value) {
      if (typeof id === "string") answer.append(options.attachment(id));
    }
  } else if (field.type === "lookup" && typeof value === "string") {
    answer.textContent = options.lookupLabel(value);
  } else if (field.type === "multi_lookup" && Array.isArray(value)) {
    answer.textContent = value
      .flatMap((id) => (typeof id === "string" ? [options.lookupLabel(id)] : []))
      .join(", ");
  } else if (field.type === "choice" && typeof value === "string") {
    answer.textContent = field.options.find(({ id }) => id === value)?.label ?? value;
  } else if (field.type === "multi_choice" && Array.isArray(value)) {
    answer.textContent = field.options
      .filter(({ id }) => value.some((selected) => selected === id))
      .map(({ label }) => label)
      .join(", ");
  } else if (typeof value === "boolean") {
    answer.textContent = value ? "Yes" : "No";
  } else {
    answer.textContent = typeof value === "object" ? JSON.stringify(value) : String(value);
  }

  group.append(label, answer);
  return group;
}

function appendFields(
  list: HTMLElement,
  fields: readonly FlowField[],
  answers: Answers,
  options: AnswerSummaryOptions,
): void {
  for (const field of fields) {
    const answer = answers[field.id];
    if (answer !== undefined) list.append(entry(field, answer, options));
  }
}

export function answerSummary(options: AnswerSummaryOptions): HTMLElement {
  const summary = document.createElement("div");
  summary.className = "answer-summary";
  if (options.definition.formatVersion === 1) {
    const list = document.createElement("dl");
    appendFields(list, options.definition.fields, options.answers, options);
    summary.append(list);
    return summary;
  }

  for (const step of options.definition.steps) {
    const fieldOrder =
      step.layout?.flatMap((node) => {
        if (node.type !== "field") return [];
        return step.fields.filter((field) => field.id === node.field);
      }) ?? step.fields;
    const list = document.createElement("dl");
    appendFields(list, fieldOrder, options.answers, options);
    if (!list.childElementCount) continue;

    const section = document.createElement("section");
    section.className = "review-section";
    const heading = document.createElement("h3");
    heading.textContent = stepTitle(step);
    section.append(heading, list);
    summary.append(section);
  }
  return summary;
}
