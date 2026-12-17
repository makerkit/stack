import { createReadStream } from "node:fs";
import { defineImport, type CsvSource, type EntityName } from "@makerkit/imports";
import type pg from "pg";

export const dispatch = defineImport({
  revision: "dispatch-v1",
  entities: {
    visit: {
      externalKey: "Visit",
      columns: { label: "Appointment" },
      links: { parent: { entity: "site", column: "Site" } },
    },
    site: {
      externalKey: "Location",
      columns: { label: "Address" },
      links: { parent: { entity: "customer", column: "Customer" } },
    },
    customer: { externalKey: "Customer", columns: { label: "Company" } },
  },
});

export const support = defineImport({
  revision: "support-v1",
  entities: {
    customer: { externalKey: "Requester ID", columns: { label: "Name" } },
    ticket: {
      externalKey: "Ticket ID",
      columns: { label: "Subject" },
      links: { parent: { entity: "customer", column: "Requester ID" } },
    },
  },
});

async function* fileBytes(path: URL) {
  yield* createReadStream(path);
}

export function sources(workflow: "dispatch"): CsvSource<EntityName<typeof dispatch>>[];
export function sources(workflow: "support"): CsvSource<EntityName<typeof support>>[];
export function sources(workflow: "dispatch" | "support"): CsvSource[];
export function sources(workflow: "dispatch" | "support"): CsvSource[] {
  const definition = workflow === "dispatch" ? dispatch : support;
  return Object.keys(definition.entities).map((entity) => {
    const file = `${entity}.csv`;
    return {
      file,
      entity,
      bytes: fileBytes(new URL(`./fixtures/${workflow}/${file}`, import.meta.url)),
    };
  });
}

/** Seeds existing customers, including one that belongs to another tenant. */
export async function seedSupport(pool: pg.Pool, table: string, tenantId: string) {
  await pool.query(
    `insert into ${table} (tenant_id, entity, external_key, label)
     values ($1, 'customer', 'C1', 'Old name'), ($1, 'customer', 'C2', 'Same name'),
            ($2, 'customer', 'OTHER', 'Other tenant')
     on conflict do nothing`,
    [tenantId, `${tenantId}-other`],
  );
}
