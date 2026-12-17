import type { IncomingMessage } from "node:http";
import { AcceptanceRefused, FormsError } from "@makerkit/forms";
import type { AttachmentVerifier } from "@makerkit/forms";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { Pool } from "pg";
import { vendorTenant } from "./review-store.ts";
import { demoSchema } from "./demo-schema.ts";

export const vendorCollector = "local-respondent";
const maxBytes = 256 * 1024;
const hasClaim = `EXISTS (
  SELECT 1 FROM ${demoSchema}.attachment AS a
  WHERE a.tenant_id = u.tenant_id AND a.upload_id = u.id
)`;
const usableUpload = `(u.expires_at > clock_timestamp() OR ${hasClaim})`;

export async function installUploadTables(db: Pool, formsSchema: string): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS ${demoSchema}.upload (
      tenant_id text NOT NULL,
      collector_id text NOT NULL,
      id text NOT NULL,
      filename text NOT NULL,
      contents bytea NOT NULL CHECK (octet_length(contents) BETWEEN 1 AND 262144),
      PRIMARY KEY (tenant_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${demoSchema}.attachment (
      tenant_id text NOT NULL,
      submission_id uuid NOT NULL,
      upload_id text NOT NULL,
      PRIMARY KEY (tenant_id, submission_id, upload_id),
      FOREIGN KEY (tenant_id, submission_id) REFERENCES "${formsSchema}".submission (tenant_id, id)
        ON DELETE CASCADE,
      FOREIGN KEY (tenant_id, upload_id) REFERENCES ${demoSchema}.upload (tenant_id, id)
    );
    ALTER TABLE ${demoSchema}.upload
      ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL
        DEFAULT (clock_timestamp() + interval '1 day'),
      ADD COLUMN IF NOT EXISTS upload_key uuid,
      ADD COLUMN IF NOT EXISTS content_type text;
    CREATE UNIQUE INDEX IF NOT EXISTS upload_request_key
      ON ${demoSchema}.upload (tenant_id, collector_id, upload_key);
    CREATE INDEX IF NOT EXISTS upload_expiry
      ON ${demoSchema}.upload (tenant_id, expires_at, id);
    CREATE INDEX IF NOT EXISTS attachment_upload
      ON ${demoSchema}.attachment (tenant_id, upload_id);
  `);
}

export async function uploadFile(db: Pool, request: IncomingMessage, filename: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,100}$/.test(filename)) {
    throw new FormsError("INVALID_REQUEST", "Invalid filename.");
  }
  const type = request.headers["content-type"];
  if (type !== "application/pdf" && type !== "text/plain") {
    throw new FormsError("INVALID_REQUEST", "Use a PDF or plain text document.");
  }
  const uploadKey = request.headers["idempotency-key"];
  if (
    typeof uploadKey !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uploadKey)
  ) {
    throw new FormsError("INVALID_REQUEST", "Supply a UUID upload key.");
  }

  const announcedLength = Number(request.headers["content-length"]);
  if (announcedLength > maxBytes)
    throw new FormsError("INVALID_REQUEST", "The file exceeds 256 KiB.");

  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk as Uint8Array);
    bytes += buffer.length;
    if (bytes > maxBytes) throw new FormsError("INVALID_REQUEST", "The file exceeds 256 KiB.");
    chunks.push(buffer);
  }
  if (bytes === 0) throw new FormsError("INVALID_REQUEST", "The file is empty.");

  const contents = Buffer.concat(chunks);
  checkFileBytes(contents, type);
  const stored = await db.query<{ id: string; filename: string }>(
    `INSERT INTO ${demoSchema}.upload (tenant_id, collector_id, id, filename, contents, upload_key, content_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (tenant_id, collector_id, upload_key) DO NOTHING
     RETURNING id, filename`,
    [
      vendorTenant,
      vendorCollector,
      `file_${crypto.randomUUID()}`,
      filename,
      contents,
      uploadKey,
      type,
    ],
  );
  if (stored.rows[0]) return stored.rows[0];

  const existing = await db.query<{ id: string; filename: string; matches: boolean }>(
    `SELECT u.id, u.filename,
            u.filename = $4 AND u.content_type = $5 AND u.contents = $6::bytea AS matches
     FROM ${demoSchema}.upload AS u
     WHERE u.tenant_id = $1 AND u.collector_id = $2 AND u.upload_key = $3
       AND ${usableUpload}`,
    [vendorTenant, vendorCollector, uploadKey, filename, type, contents],
  );
  const replay = existing.rows[0];
  if (!replay)
    throw new FormsError("INVALID_REQUEST", "This upload expired. Choose the file again.");
  if (!replay.matches) {
    throw new FormsError("IDEMPOTENCY_CONFLICT", "The upload key was used for a different file.");
  }
  return { id: replay.id, filename: replay.filename };
}

function checkFileBytes(contents: Buffer, type: "application/pdf" | "text/plain"): void {
  if (type === "application/pdf") {
    if (contents.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw new FormsError("INVALID_REQUEST", "The file does not have a PDF header.");
    }
    return;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
    if (text.includes("\0")) throw new Error("Binary content.");
  } catch {
    throw new FormsError("INVALID_REQUEST", "Plain text files must contain valid UTF-8.");
  }
}

export const claimUploads: AttachmentVerifier<SqlExecutor> = async ({
  tx,
  tenantId,
  collectorId,
  submission,
  attachments,
}) => {
  const fileIds = new Set(attachments.flatMap((attachment) => attachment.fileIds));
  for (const id of fileIds) {
    const upload = await tx.query(
      `SELECT 1 FROM ${demoSchema}.upload AS u
       WHERE u.tenant_id = $1 AND u.collector_id = $2 AND u.id = $3
         AND ${usableUpload}
       FOR SHARE`,
      [tenantId, collectorId, id],
    );
    if (upload.rows.length !== 1) throw new AcceptanceRefused("UPLOAD_UNAVAILABLE");

    await tx.query(
      `INSERT INTO ${demoSchema}.attachment (tenant_id, submission_id, upload_id)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [tenantId, submission.id, id],
    );
  }
};

/** Called by the application's retention job for a verified tenant. */
export async function pruneUploads(db: Pool, tenantId: string, limit = 100): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new RangeError("Invalid batch size.");
  const tx = await db.connect();
  let discard = false;
  try {
    await tx.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const expired = await tx.query<{ id: string }>(
      `SELECT u.id FROM ${demoSchema}.upload AS u
       WHERE u.tenant_id = $1 AND u.expires_at <= clock_timestamp() AND NOT ${hasClaim}
       ORDER BY u.expires_at, u.id
       LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [tenantId, limit],
    );
    // Refresh the snapshot after locking candidates so a just-committed claim can protect its file.
    const removed = await tx.query(
      `DELETE FROM ${demoSchema}.upload AS u
       WHERE u.tenant_id = $1 AND u.id = ANY($2::text[]) AND NOT ${hasClaim}`,
      [tenantId, expired.rows.map(({ id }) => id)],
    );
    await tx.query("COMMIT");
    return removed.rowCount ?? 0;
  } catch (error) {
    try {
      await tx.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    tx.release(discard);
  }
}

export async function uploadNames(db: Pool, ids: readonly string[]) {
  if (!ids.length) return {};
  const result = await db.query<{ id: string; filename: string }>(
    `SELECT u.id, u.filename FROM ${demoSchema}.upload AS u
     WHERE u.tenant_id = $1 AND u.collector_id = $2 AND u.id = ANY($3::text[])
       AND ${usableUpload}`,
    [vendorTenant, vendorCollector, ids],
  );
  return Object.fromEntries(result.rows.map(({ id, filename }) => [id, filename]));
}

export async function reviewUpload(db: Pool, submissionId: string, fileId: string) {
  const result = await db.query<{ filename: string; contents: Buffer }>(
    `SELECT u.filename, u.contents FROM ${demoSchema}.attachment AS a
     JOIN ${demoSchema}.upload AS u ON u.tenant_id = a.tenant_id AND u.id = a.upload_id
     WHERE a.tenant_id = $1 AND a.submission_id = $2 AND a.upload_id = $3`,
    [vendorTenant, submissionId, fileId],
  );
  return result.rows[0];
}
