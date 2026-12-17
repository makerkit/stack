import type { JsonValue } from "@makerkit/booking-core";

type Task = { value: JsonValue } | { text: string };

/**
 * Encodes already validated, detached JSON as v1 UTF-8 bytes. Object keys use
 * lexicographic UTF-16 order (including numeric-looking keys); arrays keep order.
 * JSON string/number escaping follows JSON.stringify, including negative zero.
 * Callers must validate JSON first so getters and arbitrary serializers never run.
 */
export function canonicalJsonBytes(value: JsonValue): Uint8Array<ArrayBuffer> {
  const chunks: string[] = [];
  const tasks: Task[] = [{ value }];

  // Iteration avoids stack overflow for deeply nested, valid metadata.
  while (tasks.length > 0) {
    const task = tasks.pop()!;
    if ("text" in task) {
      chunks.push(task.text);
    } else {
      appendCanonicalValue(task.value, tasks, chunks);
    }
  }

  return new TextEncoder().encode(chunks.join(""));
}

function appendCanonicalValue(value: JsonValue, tasks: Task[], chunks: string[]): void {
  if (value === null || typeof value !== "object") {
    chunks.push(JSON.stringify(value));
    return;
  }

  const array = Array.isArray(value);
  const keys = array ? value.map((_, index) => String(index)) : Object.keys(value).sort();
  chunks.push(array ? "[" : "{");
  tasks.push({ text: array ? "]" : "}" });

  for (let index = keys.length - 1; index >= 0; index--) {
    const key = keys[index]!;
    if (index < keys.length - 1) tasks.push({ text: "," });
    tasks.push({ value: (value as Record<string, JsonValue>)[key]! });
    if (!array) tasks.push({ text: `${JSON.stringify(key)}:` });
  }
}
