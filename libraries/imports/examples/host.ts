import { classifyMatch, type ImportHost, type Link, type WriteContext } from "@makerkit/imports";

type RecordRow = { id: string; revision: string; label: string; parentId: string | null };

function parentId(links: Readonly<Record<string, Link>>) {
  const parent = links.parent;
  if (parent?.kind === "record") return parent.record.id;
  return parent?.current?.id ?? null;
}

/**
 * A host for the dispatch and support definitions: every entity has a `label` column and an
 * optional `parent` link, stored in one record table.
 */
export function demoHost(options: {
  tenantId: string;
  /** The quoted, schema-qualified record table. */
  table: string;
  beforeWrite?: (input: WriteContext) => Promise<void>;
}): ImportHost {
  const { table } = options;
  return {
    async authorize({ actor }) {
      if (actor.tenantId !== options.tenantId) return { allowed: false, reason: "unknown_tenant" };
      return true;
    },
    async lookup({ tx, tenantId, identity, phase }) {
      const { rows } = await tx.query<RecordRow>(
        `select id::text, revision::text from ${table}
         where tenant_id = $1 and entity = $2 and external_key = $3
         ${phase === "commit" ? "for update" : ""}`,
        [tenantId, identity.entity, identity.key],
      );
      return rows[0] ?? null;
    },
    async inspect({ tx, tenantId, current, values, links }) {
      if (!values.label?.trim()) {
        return { action: "rejected", reason: "REQUIRED", field: "label" };
      }

      if (!current) return { action: "create" };
      const { rows } = await tx.query<RecordRow>(
        `select label, parent_id::text as "parentId" from ${table} where tenant_id = $1 and id = $2`,
        [tenantId, current.id],
      );
      const record = rows[0];
      const parent = links.parent;
      const newParent = parent?.kind === "planned" && parent.current === null;
      const unchanged =
        !newParent && record?.label === values.label && record?.parentId === parentId(links);
      return { action: classifyMatch({ matched: true, unchanged }) };
    },
    async write(context) {
      await options.beforeWrite?.(context);
      const { tx, tenantId, identity, values, links, current } = context;
      const fields = [tenantId, identity.entity, identity.key, values.label, parentId(links)];
      if (current) {
        const { rows } = await tx.query<RecordRow>(
          `update ${table} set label = $4, parent_id = $5, revision = revision + 1
           where tenant_id = $1 and entity = $2 and external_key = $3 and revision = $6
           returning id::text, revision::text`,
          [...fields, current.revision],
        );
        if (!rows[0]) throw new Error("Conditional update lost");
        return rows[0];
      }

      const { rows } = await tx.query<RecordRow>(
        `insert into ${table} (tenant_id, entity, external_key, label, parent_id)
         values ($1, $2, $3, $4, $5) returning id::text, revision::text`,
        fields,
      );
      return rows[0]!;
    },
  };
}
