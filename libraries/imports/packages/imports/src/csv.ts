import { ImportsError } from "./errors.ts";

type ParserState = "start" | "plain" | "quoted" | "closed";

/** Why a CSV source was refused, reported as `details.reason` of `CSV_MALFORMED`. */
type MalformedReason =
  | "invalid_utf8"
  | "nul_character"
  | "record_too_long"
  | "unexpected_quote"
  | "text_after_quote"
  | "unclosed_quote";

const maxRecordLength = 1_000_000;

/**
 * Parses RFC 4180 CSV from UTF-8 bytes. `source` is the file's index among the staged
 * sources; errors report it instead of the file name.
 */
export async function* csvRecords(bytes: AsyncIterable<Uint8Array>, source = 0) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let fields: string[] = [];
  let cell = "";
  // A `let` would stay narrowed to "start" here, since TypeScript ignores writes in `parse`.
  const parser: { state: ParserState } = { state: "start" };
  // A CR ends the record, so a directly following LF must not end another one.
  let skipLineFeed = false;
  let record = 1;
  let recordLength = 0;

  function malformed(reason: MalformedReason, cause?: unknown) {
    return new ImportsError("CSV_MALFORMED", `CSV record ${record} is malformed: ${reason}.`, {
      details: { source, record, reason },
      cause,
    });
  }

  function decode(chunk?: Uint8Array) {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch (error) {
      throw malformed("invalid_utf8", error);
    }
  }

  function* parse(chunk: string) {
    for (const character of chunk) {
      if (skipLineFeed) {
        skipLineFeed = false;
        if (character === "\n") continue;
      }

      // PostgreSQL text cannot hold NUL.
      if (character === "\0") throw malformed("nul_character");
      recordLength++;
      if (recordLength > maxRecordLength) throw malformed("record_too_long");

      if (parser.state === "quoted") {
        if (character === '"') parser.state = "closed";
        else cell += character;
        continue;
      }

      if (character === '"') {
        if (parser.state === "plain") throw malformed("unexpected_quote");
        // A quote directly after a closing quote is an escaped quote.
        if (parser.state === "closed") cell += character;
        parser.state = "quoted";
        continue;
      }

      if (character === "," || character === "\n" || character === "\r") {
        fields.push(cell);
        cell = "";
        parser.state = "start";
        if (character !== ",") {
          yield fields;
          fields = [];
          record++;
          recordLength = 0;
          skipLineFeed = character === "\r";
        }
        continue;
      }

      if (parser.state === "closed") throw malformed("text_after_quote");
      parser.state = "plain";
      cell += character;
    }
  }

  for await (const chunk of bytes) yield* parse(decode(chunk));
  yield* parse(decode());

  if (parser.state === "quoted") throw malformed("unclosed_quote");
  if (recordLength > 0) yield [...fields, cell];
}
