import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join, parse, resolve } from "node:path";
import { BookingError } from "@makerkit/booking";
import { renderSql } from "@makerkit/stack-kit/sql";
import { migrations } from "../migrations.ts";

interface Entry {
  idx: number;
  version: "7";
  when: number;
  tag: string;
  breakpoints: boolean;
}
interface Journal {
  version: "7";
  dialect: "postgresql";
  entries: Entry[];
}

function fail(reason: string): never {
  throw new BookingError(
    "ADAPTER_ERROR",
    "Could not export booking migration. Use a writable directory without symlinks, a supported PostgreSQL journal, and no conflicting booking artifacts; retry after resolving the conflict.",
    { details: { reason, value: "export" } },
  );
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

// Validate every existing path component before creating a child. No symlink is followed,
// including ancestors of the user-selected output directory and the meta directory.
async function directory(path: string): Promise<void> {
  const root = parse(path).root;
  let current = root;
  for (const part of path.slice(root.length).split("/").filter(Boolean)) {
    current = join(current, part);
    try {
      await mkdir(current);
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
    }
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("export_path_unsafe");
  }
}

function isJournalEntry(entry: unknown, idx: number): entry is Entry {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "idx" in entry &&
    entry.idx === idx &&
    "version" in entry &&
    entry.version === "7" &&
    "when" in entry &&
    typeof entry.when === "number" &&
    Number.isSafeInteger(entry.when) &&
    "tag" in entry &&
    typeof entry.tag === "string" &&
    /^[A-Za-z0-9_-]+$/.test(entry.tag) &&
    "breakpoints" in entry &&
    typeof entry.breakpoints === "boolean"
  );
}

function journalValue(value: unknown): Journal {
  if (
    typeof value !== "object" ||
    value === null ||
    !("version" in value) ||
    value.version !== "7" ||
    !("dialect" in value) ||
    value.dialect !== "postgresql" ||
    !("entries" in value) ||
    !Array.isArray(value.entries)
  ) {
    fail("export_journal_unsupported");
  }

  // Entries must also be strictly increasing in time and unique by tag.
  let lastWhen = -1;
  const tags = new Set<string>();
  for (const [idx, entry] of (value.entries as unknown[]).entries()) {
    if (!isJournalEntry(entry, idx) || entry.when <= lastWhen || tags.has(entry.tag)) {
      fail("export_journal_unsupported");
    }
    lastWhen = entry.when;
    tags.add(entry.tag);
  }
  return value as Journal;
}

/** Writes and closes a file this export just created exclusively. */
async function writeAndClose(file: FileHandle, contents: string): Promise<void> {
  try {
    await file.writeFile(contents, "utf8");
  } finally {
    await file.close();
  }
}

async function readJournal(path: string): Promise<Journal> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return { version: "7", dialect: "postgresql", entries: [] };
    }
    throw error;
  }
  try {
    if (!(await file.stat()).isFile()) fail("export_path_unsafe");
    return journalValue(JSON.parse(await file.readFile("utf8")) as unknown);
  } finally {
    await file.close();
  }
}

/**
 * The newest Booking migration version a journal entry exports, or 0 for another entry.
 * Exports are tagged `NNNN_booking_vN`; a bare `NNNN_booking` came from version 1.
 */
function exportedVersion(tag: string): number {
  const match = /_booking(?:_v([1-9][0-9]*))?$/.exec(tag);
  if (match === null) return 0;
  return match[1] === undefined ? 1 : Number(match[1]);
}

/**
 * Writes a PostgreSQL v7 drizzle-kit custom SQL migration and appends its journal entry.
 * Refuses when the journal already exports the latest version. Existing SQL/snapshots remain
 * untouched. A directory lock serializes cooperating exports;
 * exclusive creates reject conflicts, and a staged journal is renamed only after SQL is ready.
 * Node-only; the caller must apply the emitted script inside its migration transaction.
 */
export async function exportDrizzleKit(input: {
  directory: string;
  schema?: string;
}): Promise<{ paths: string[] }> {
  // Validate and render before any filesystem mutation.
  const rendered = await renderSql({
    migrations,
    ...(input.schema === undefined ? {} : { schema: input.schema }),
  });
  const output = resolve(input.directory);
  const meta = join(output, "meta");
  const journalPath = join(meta, "_journal.json");
  const lockPath = join(output, ".booking-export.lock");
  const stagedPath = join(meta, ".booking-journal.tmp");
  let lock;
  let sqlPath: string | undefined;
  let staged = false;
  let created = false;
  let committed = false;
  try {
    await directory(output);
    try {
      lock = await open(lockPath, "wx");
    } catch (error) {
      if (hasErrorCode(error, "EEXIST")) {
        throw new BookingError(
          "ADAPTER_ERROR",
          `Booking export lock ${lockPath} already exists. After confirming no export is running, remove this lock file and retry.`,
          { details: { reason: "export_locked", value: lockPath } },
        );
      }
      throw error;
    }
    await directory(meta);

    const journal = await readJournal(journalPath);
    const idx = journal.entries.length;
    // A journal that already exports an older version gets a new script. It validates the
    // recorded history and applies only the pending migrations, so an upgrade is one more entry.
    const latest = migrations.migrations.length;
    const exported = Math.max(0, ...journal.entries.map((entry) => exportedVersion(entry.tag)));
    if (exported >= latest) fail("export_conflict");
    const tag = `${String(idx).padStart(4, "0")}_booking_v${latest}`;

    sqlPath = join(output, `${tag}.sql`);
    const file = await open(sqlPath, "wx");
    created = true;
    await writeAndClose(file, rendered);

    // journalValue requires strictly increasing `when`; stay monotonic even if the clock is not.
    const when = Math.max(Date.now(), (journal.entries.at(-1)?.when ?? -1) + 1);
    if (!Number.isSafeInteger(when)) fail("export_journal_unsupported");
    journal.entries.push({ idx, version: "7", when, tag, breakpoints: true });

    const next = await open(stagedPath, "wx");
    staged = true;
    await writeAndClose(next, `${JSON.stringify(journal, null, 2)}\n`);
    await rename(stagedPath, journalPath);
    staged = false;
    committed = true;
    return { paths: [sqlPath, journalPath] };
  } catch (error) {
    if (error instanceof BookingError) throw error;
    return fail("export_failed");
  } finally {
    if (staged) await unlink(stagedPath).catch(() => {});
    if (created && !committed && sqlPath !== undefined) await unlink(sqlPath).catch(() => {});
    if (lock) {
      await lock.close();
      await unlink(lockPath);
    }
  }
}
