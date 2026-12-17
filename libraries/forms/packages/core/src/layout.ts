import { isRecord, isWellFormedText, MAX_FIELDS } from "./fields.ts";
import type { Checked } from "./fields.ts";

const MAX_LAYOUT_NODES = MAX_FIELDS + 20;
const MAX_LAYOUT_TEXT_LENGTH = 8_192;
const MAX_HEADING_LENGTH = 120;
const MAX_PARAGRAPH_LENGTH = 2_000;

export type LayoutNode =
  | { readonly type: "field"; readonly field: string }
  | { readonly type: "heading" | "paragraph"; readonly text: string };

function parseNode(input: unknown): LayoutNode | null {
  if (!isRecord(input) || Object.keys(input).length !== 2) return null;

  const { type } = input;
  if (type === "field" && typeof input.field === "string") {
    return { type, field: input.field };
  }
  if (type !== "heading" && type !== "paragraph") return null;

  const { text } = input;
  const maxLength = type === "heading" ? MAX_HEADING_LENGTH : MAX_PARAGRAPH_LENGTH;
  if (
    typeof text !== "string" ||
    text.length > maxLength ||
    !text.trim() ||
    !isWellFormedText(text)
  ) {
    return null;
  }

  return { type, text };
}

export function parseLayout(
  input: unknown,
  fields: readonly { readonly id: string }[],
  path: readonly string[],
): Checked<readonly LayoutNode[]> {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_LAYOUT_NODES) {
    return { ok: false, issues: [{ code: "invalid", path }] };
  }

  const fieldIds = new Set(fields.map((field) => field.id));
  const placed = new Set<string>();
  const layout: LayoutNode[] = [];
  let textLength = 0;
  for (const [index, rawNode] of (input as unknown[]).entries()) {
    const nodePath = [...path, String(index)];
    const node = parseNode(rawNode);
    if (!node) return { ok: false, issues: [{ code: "invalid", path: nodePath }] };

    if (node.type === "field") {
      const fieldPath = [...nodePath, "field"];
      if (!fieldIds.has(node.field)) {
        return { ok: false, issues: [{ code: "unknown_field", path: fieldPath }] };
      }
      if (placed.has(node.field)) {
        return { ok: false, issues: [{ code: "duplicate", path: fieldPath }] };
      }

      placed.add(node.field);
    } else {
      textLength += node.text.length;
      if (textLength > MAX_LAYOUT_TEXT_LENGTH) {
        return { ok: false, issues: [{ code: "too_long", path: [...nodePath, "text"] }] };
      }
    }
    layout.push(node);
  }

  if (placed.size !== fields.length) {
    return { ok: false, issues: [{ code: "invalid", path }] };
  }
  return { ok: true, value: layout };
}
