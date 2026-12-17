import { expect, test } from "vite-plus/test";
import { csvRecords } from "../src/csv.ts";
import { isImportsError } from "../src/index.ts";

async function* bytes(text: string | Uint8Array) {
  const encoded = typeof text === "string" ? new TextEncoder().encode(text) : text;
  for (const byte of encoded) yield Uint8Array.of(byte);
}

async function read(text: string | Uint8Array) {
  const records = [];
  for await (const record of csvRecords(bytes(text), 3)) records.push(record);
  return records;
}

async function refusal(text: string | Uint8Array) {
  try {
    await read(text);
  } catch (error) {
    if (isImportsError(error, "CSV_MALFORMED")) return error.details;
    throw error;
  }
  throw new Error("expected CSV_MALFORMED");
}

test("preserves quoted newlines, escaped quotes and UTF-8 across chunk boundaries", async () => {
  await expect(read('﻿A,B\r\n"基隆","hello, ""team""\r\nnext"\r\nlast,')).resolves.toEqual([
    ["A", "B"],
    ["基隆", 'hello, "team"\r\nnext'],
    ["last", ""],
  ]);
});

test("rejects unterminated quotes rather than silently losing the final row", async () => {
  expect(await refusal('A,B\n"truncated')).toEqual({
    source: 3,
    record: 2,
    reason: "unclosed_quote",
  });
});

test.each([
  ["A,B\nx\0y", "nul_character"],
  ['A,B\nab"c', "unexpected_quote"],
  ['A,B\n"a"b', "text_after_quote"],
] as const)("refuses malformed CSV %j with CSV_MALFORMED %s", async (text, reason) => {
  expect(await refusal(text)).toEqual({ source: 3, record: 2, reason });
});

test("invalid UTF-8 is CSV_MALFORMED, not a TypeError from TextDecoder", async () => {
  expect(await refusal(Uint8Array.of(0x41, 0x0a, 0xff, 0x0a))).toMatchObject({
    reason: "invalid_utf8",
  });
});
