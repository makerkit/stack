import type { AnswerValue, RepeatItem, Step } from "@makerkit/forms";

export function controlId(path: readonly string[]): string {
  if (path.length === 1 && path[0]) return path[0];
  return `repeat:${JSON.stringify(path)}`;
}

export function button(label: string, type: "submit" | "button" = "button"): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = type;
  element.textContent = label;
  return element;
}

export function asItems(value: AnswerValue | undefined): readonly RepeatItem[] {
  if (!Array.isArray(value)) return [];
  if (!value.every((row: RepeatItem | string) => typeof row === "object")) return [];
  return value as readonly RepeatItem[];
}

export function stepTitle(step: Step): string {
  const authored = step.layout?.find((node) => node.type === "heading");
  if (authored?.type === "heading") return authored.text;
  return step.id.replace(/[_-]/g, " ");
}
