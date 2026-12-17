import {
  defineMigrations,
  ident,
  isInTransaction,
  sql,
  unsafeRawSql,
  validateSchemaName,
} from "@makerkit/stack-kit/sql";
import type {
  MigrationSet,
  SqlExecutor,
  SqlFragment,
  TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import type {
  ApprovalEvent,
  ApprovalScope,
  ApprovalsStore,
  ApprovalsStoreTransaction,
  StoredApproval,
} from "./index.ts";
import { transactionRequired } from "./errors.ts";

/** The schema Approvals uses when the consumer picks none. */
export const defaultApprovalsSchema = "approvals";

/** Approvals' migrations. Apply them with `migrate` from `@makerkit/stack-kit/sql`. */
export const migrations: MigrationSet = defineMigrations({
  namespace: "approvals",
  defaultSchema: defaultApprovalsSchema,
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: `
CREATE TABLE __SCHEMA__.approval (
 tenant_id text NOT NULL, type text NOT NULL, subject_id text NOT NULL, id text NOT NULL,
 subject_version text NOT NULL, request_key text NOT NULL, requested_by text NOT NULL,
 initial_assignee_id text, assignee_id text, decision text, decided_by text,
 revision bigint NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CONSTRAINT approval_decision_check CHECK ((decision IS NULL)=(decided_by IS NULL)),
 CONSTRAINT approval_pkey PRIMARY KEY (tenant_id,type,subject_id,id),
 CONSTRAINT approval_request_key_key UNIQUE (tenant_id,type,subject_id,request_key)
);
CREATE TABLE __SCHEMA__.event (
 tenant_id text NOT NULL, type text NOT NULL, subject_id text NOT NULL, approval_id text NOT NULL,
 key text NOT NULL, action text NOT NULL,
 actor_id text NOT NULL, value text, revision bigint NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CONSTRAINT event_action_check CHECK (action IN ('request','assign','decide')),
 CONSTRAINT event_pkey PRIMARY KEY (tenant_id,type,subject_id,approval_id,key),
 CONSTRAINT event_revision_key UNIQUE (tenant_id,type,subject_id,approval_id,revision),
 CONSTRAINT event_approval_fkey FOREIGN KEY (tenant_id,type,subject_id,approval_id)
   REFERENCES __SCHEMA__.approval (tenant_id,type,subject_id,id) ON DELETE CASCADE
);
`,
    },
  ],
});

export type PostgresApprovalsStoreOptions = {
  /** The schema the migrations were applied to. Defaults to `approvals`. */
  schema?: string;
};

const isoTime = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// Constant column lists. bigint revisions are selected as text so the driver never rounds them; parse them back once here.
const approvalColumns = unsafeRawSql(
  `tenant_id AS "tenantId",type,subject_id AS "subjectId",id,subject_version AS "subjectVersion",
  requested_by AS "requestedBy",assignee_id AS "assigneeId",decision,decided_by AS "decidedBy",
  revision::text,${isoTime("created_at")} AS "createdAt"`,
);
const eventColumns = unsafeRawSql(
  `key,action,actor_id AS "actorId",value,revision::text,${isoTime("created_at")} AS "createdAt"`,
);

type ApprovalRow = Omit<StoredApproval, "revision"> & { revision: string };
type EventRow = Omit<ApprovalEvent, "revision"> & { revision: string };

const toApproval = (row: ApprovalRow): StoredApproval => ({
  ...row,
  revision: Number(row.revision),
});
const toEvent = (row: EventRow): ApprovalEvent => ({ ...row, revision: Number(row.revision) });
const instant = (value: Date | null) => value?.toISOString() ?? null;

/**
 * Stores approvals in PostgreSQL through any `SqlExecutor`. The executor must provide
 * `transaction`; assignments and decisions require READ COMMITTED.
 */
export function postgresApprovalsStore(
  executor: TransactionalSqlExecutor,
  options: PostgresApprovalsStoreOptions = {},
): ApprovalsStore {
  const schema = validateSchemaName(options.schema, defaultApprovalsSchema);
  const approvalTable = ident(schema, "approval");
  const eventTable = ident(schema, "event");

  function bind(tx: SqlExecutor): ApprovalsStoreTransaction {
    async function rows<Row>(query: SqlFragment): Promise<Row[]> {
      // Stack transaction executors supply savepoints. A query-only wrapper may
      // instead point to a pool, which would commit outside the host transaction.
      if (!tx.savepoint && !(await isInTransaction(tx))) throw transactionRequired();
      return (await tx.query<Row>(query.text, query.values)).rows;
    }
    const scopeIs = (scope: ApprovalScope) =>
      sql`tenant_id=${scope.tenantId} AND type=${scope.type} AND subject_id=${scope.subjectId}`;
    const eventsOf = (approval: StoredApproval) =>
      sql`${scopeIs(approval)} AND approval_id=${approval.id}`;

    return {
      executor: tx,
      async request(input) {
        // A joined caller can catch a failure and commit. Write each state change
        // and its replay key together, deriving the event from the persisted row.
        const [row] = await rows<ApprovalRow>(sql`
          WITH created AS (
            INSERT INTO ${approvalTable}
              (tenant_id,type,subject_id,id,subject_version,request_key,requested_by,
               initial_assignee_id,assignee_id,created_at)
            VALUES (${input.tenantId},${input.type},${input.subjectId},${crypto.randomUUID()},
              ${input.subjectVersion},${input.key},${input.actorId},${input.assigneeId},
              ${input.assigneeId},COALESCE(${instant(input.createdAt)}::timestamptz,clock_timestamp()))
            ON CONFLICT (tenant_id,type,subject_id,request_key) DO NOTHING
            RETURNING *
          ), recorded AS (
            INSERT INTO ${eventTable}
              (tenant_id,type,subject_id,approval_id,key,action,actor_id,value,revision,created_at)
            SELECT tenant_id,type,subject_id,id,request_key,'request',requested_by,
              initial_assignee_id,revision,created_at FROM created
          )
          SELECT ${approvalColumns} FROM created`);
        if (row) return { status: "created", approval: toApproval(row) };

        // A replay must match the original request. Compare with the initial assignee
        // because later assignments may have changed the current one.
        const [existing] = await rows<ApprovalRow>(sql`SELECT ${approvalColumns}
          FROM ${approvalTable} WHERE ${scopeIs(input)} AND request_key=${input.key}
            AND requested_by=${input.actorId} AND subject_version=${input.subjectVersion}
            AND initial_assignee_id IS NOT DISTINCT FROM ${input.assigneeId}::text`);
        if (!existing) return { status: "key_conflict" };
        return { status: "duplicate", approval: toApproval(existing) };
      },
      async get(scope, id, lock = false) {
        // Transitions lock the row before they authorize and compare revisions, so a concurrent
        // transition waits here and then reads the committed state, not a stale snapshot.
        const [row] = await rows<ApprovalRow>(sql`SELECT ${approvalColumns} FROM ${approvalTable}
          WHERE ${scopeIs(scope)} AND id=${id}${lock ? sql` FOR UPDATE` : sql``}`);
        return row ? toApproval(row) : null;
      },
      async event(approval, key) {
        const [row] = await rows<EventRow>(sql`SELECT ${eventColumns} FROM ${eventTable}
          WHERE ${eventsOf(approval)} AND key=${key}`);
        return row ? toEvent(row) : null;
      },
      async history(approval, afterRevision, limit) {
        // Qualified: the select list aliases revision::text as revision, which sorts as text.
        const found = await rows<EventRow>(sql`SELECT ${eventColumns} FROM ${eventTable}
          WHERE ${eventsOf(approval)} AND revision>${afterRevision} AND revision<=${approval.revision}
          ORDER BY ${eventTable}.revision LIMIT ${limit}`);
        return found.map(toEvent);
      },
      async update(approval, event) {
        // The revision and open-decision guards make a concurrent writer fail as stale.
        const assign = event.action === "assign";
        const decide = event.action === "decide";
        const [row] = await rows<ApprovalRow>(sql`
          WITH changed AS (
            UPDATE ${approvalTable}
            SET revision=revision+1,
              assignee_id=CASE WHEN ${assign} THEN ${event.value} ELSE assignee_id END,
              decision=CASE WHEN ${decide} THEN ${event.value} ELSE decision END,
              decided_by=CASE WHEN ${decide} THEN ${event.actorId} ELSE decided_by END
            WHERE ${scopeIs(approval)} AND id=${approval.id} AND revision=${approval.revision}
              AND decision IS NULL
            RETURNING *
          ), recorded AS (
            INSERT INTO ${eventTable}
              (tenant_id,type,subject_id,approval_id,key,action,actor_id,value,revision,created_at)
            SELECT tenant_id,type,subject_id,id,${event.key},${event.action},${event.actorId},
              ${event.value},revision,COALESCE(${instant(event.createdAt)}::timestamptz,clock_timestamp())
            FROM changed
          )
          SELECT ${approvalColumns} FROM changed`);
        return row ? toApproval(row) : null;
      },
    };
  }

  return {
    transaction: (work) => executor.transaction((tx) => work(bind(tx))),
    inTransaction(tx) {
      if (
        tx === executor ||
        typeof tx?.transaction === "function" ||
        typeof tx?.query !== "function"
      ) {
        throw transactionRequired();
      }
      return bind(tx);
    },
  };
}
