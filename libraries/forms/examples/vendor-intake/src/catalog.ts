import { FormsError, listLookupReferences } from "@makerkit/forms";
import type { Answers, LookupSource, LookupVerifier, PublishedForm } from "@makerkit/forms";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { Pool } from "pg";
import { vendorTenant } from "./review-store.ts";
import { vendorCollector } from "./upload-store.ts";
import { demoSchema } from "./demo-schema.ts";

export const partnerSource = { id: "partnerDirectory", version: 1 } as const;

interface Partner {
  readonly id: string;
  readonly label: string;
}

export async function installCatalog(pool: Pool, formsSchema: string): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${demoSchema}.partner (
      tenant_id text NOT NULL,
      id text NOT NULL,
      label text NOT NULL,
      active boolean NOT NULL DEFAULT true,
      PRIMARY KEY (tenant_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${demoSchema}.selected_partner (
      tenant_id text NOT NULL,
      submission_id uuid NOT NULL,
      id text NOT NULL,
      label text NOT NULL,
      PRIMARY KEY (tenant_id, submission_id, id),
      FOREIGN KEY (tenant_id, submission_id) REFERENCES "${formsSchema}".submission(tenant_id, id)
        ON DELETE CASCADE
    );
  `);
  await pool.query(
    `INSERT INTO ${demoSchema}.partner (tenant_id, id, label)
     VALUES ($1, 'harbor', 'Harbor Logistics'), ($1, 'summit', 'Summit Supply'),
            ('other-tenant', 'private', 'Harbor Private Partner')
     ON CONFLICT DO NOTHING`,
    [vendorTenant],
  );
}

function knownSource(source: LookupSource): boolean {
  return source.id === partnerSource.id && source.version === partnerSource.version;
}

export async function searchPartners(
  pool: Pool,
  scope: { tenantId: string; collectorId: string },
  params: URLSearchParams,
) {
  const query = params.get("q")?.trim() ?? "";
  const source = { id: params.get("source") ?? "", version: Number(params.get("version")) };
  if (!knownSource(source) || scope.collectorId !== vendorCollector || query.length > 80) {
    throw new FormsError("INVALID_REQUEST", "Unknown catalog search.");
  }
  if (!query) return { options: [] };

  const result = await pool.query<Partner>(
    `SELECT id, label FROM ${demoSchema}.partner
     WHERE tenant_id = $1 AND active AND strpos(lower(label), lower($2)) > 0
     ORDER BY label, id LIMIT 10`,
    [scope.tenantId, query],
  );
  return { options: result.rows };
}

export const verifyPartners: LookupVerifier<SqlExecutor> = async ({
  tx,
  tenantId,
  collectorId,
  submission,
  target,
  lookups,
}) => {
  for (const { path, source, selectedId } of lookups) {
    const partner =
      knownSource(source) && collectorId === vendorCollector
        ? (
            await tx.query<Partner>(
              `SELECT id, label FROM ${demoSchema}.partner
         WHERE tenant_id = $1 AND id = $2 AND active FOR SHARE`,
              [tenantId, selectedId],
            )
          ).rows[0]
        : undefined;
    if (!partner) {
      throw new FormsError("INVALID_ANSWERS", "The selected partner is unavailable.", [
        { code: "invalid_lookup", path },
      ]);
    }
    if (target.intent === "finalize") {
      await tx.query(
        `INSERT INTO ${demoSchema}.selected_partner (tenant_id, submission_id, id, label)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [tenantId, submission.id, partner.id, partner.label],
      );
    }
  }
};

export async function draftPartnerLabels(pool: Pool, publication: PublishedForm, answers: Answers) {
  const ids = listLookupReferences(publication.definition, answers)
    .filter(({ source }) => knownSource(source))
    .map(({ selectedId }) => selectedId);
  if (ids.length === 0) return {};

  const result = await pool.query<Partner>(
    `SELECT id, label FROM ${demoSchema}.partner WHERE tenant_id = $1 AND id = ANY($2::text[]) AND active`,
    [vendorTenant, ids],
  );
  return Object.fromEntries(result.rows.map(({ id, label }) => [id, label]));
}

export async function finalizedPartnerLabels(pool: Pool, submissionId: string) {
  const result = await pool.query<Partner>(
    `SELECT id, label FROM ${demoSchema}.selected_partner WHERE tenant_id = $1 AND submission_id = $2`,
    [vendorTenant, submissionId],
  );
  return Object.fromEntries(result.rows.map(({ id, label }) => [id, label]));
}
