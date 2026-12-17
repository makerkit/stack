import { sql } from "@makerkit/stack-kit/sql";
import type { SqlFragment } from "@makerkit/stack-kit/sql";

export interface InstallationCheckRow {
  readonly tenant_id_type: string;
  readonly has_release_baseline: boolean;
}

/**
 * Reads the installation's tenant type and checks that the critical tables, columns,
 * indexes and the submission triggers exist as the release expects. A ledger entry alone
 * cannot establish that a restored schema is usable.
 *
 * @param schema The quoted schema fragment, `ident(schemaName)`.
 * @param prefix The same schema as text with a trailing dot, for `to_regclass` lookups.
 */
export function installationCheck(schema: SqlFragment, prefix: string): SqlFragment {
  return sql`
    SELECT tenant_id_type,
           NOT EXISTS (
             SELECT 1
             FROM (VALUES
               ('field_library'), ('form'), ('revision'), ('collection'), ('submission'),
               ('receipt'), ('submission_score'), ('submission_amendment'), ('submission_checkpoint'),
               ('form_occupancy'), ('collector_occupancy')
             ) AS expected(relation_name)
             WHERE NOT EXISTS (
               SELECT 1 FROM pg_catalog.pg_attribute a
               WHERE a.attrelid = pg_catalog.to_regclass(${prefix}::text || expected.relation_name)
                 AND a.attname = 'tenant_id' AND NOT a.attisdropped AND a.attnotnull
                 AND a.atttypid = pg_catalog.to_regtype(tenant_id_type)
             )
           ) AND NOT EXISTS (
             SELECT 1
             FROM (VALUES
               ('receipt','collector_id','text',true),
               ('receipt','key','text',true),
               ('receipt','fingerprint','text',false),
               ('receipt','submission_id','uuid',false),
               ('receipt','version','int4',false),
               ('receipt','status','text',false),
               ('receipt','outcome_id','text',false),
               ('receipt','checkpoint_step_id','text',false),
               ('receipt','expires_at','timestamptz',true),
               ('field_library','key','text',true),
               ('field_library','version','int4',true),
               ('field_library','entry','jsonb',true),
               ('form','archived_at','timestamptz',false),
               ('form','purging','bool',true),
               ('submission','superseded','bool',true),
               ('submission','finalized_at','timestamptz',false),
               ('submission','migrated_from_id','uuid',false),
               ('collection','opens_at','timestamptz',false),
               ('collection','closes_at','timestamptz',false),
               ('submission', 'answers', 'jsonb', true),
               ('submission', 'context', 'jsonb', false),
               ('submission', 'amends_submission_id', 'uuid', false),
               ('submission', 'last_saved_at', 'timestamptz', true),
               ('submission', 'outcome_id', 'text', false),
               ('form_occupancy', 'form_id', 'uuid', true),
               ('form_occupancy', 'shard', 'int4', true),
               ('form_occupancy', 'collectors', 'int8', true),
               ('collector_occupancy', 'form_id', 'uuid', true),
               ('collector_occupancy', 'collector_id', 'text', true),
               ('collector_occupancy', 'shard', 'int4', false),
               ('collector_occupancy', 'responses', 'int8', true)
             ) AS expected(relation_name, column_name, type_name, required)
             WHERE NOT EXISTS (
               SELECT 1 FROM pg_catalog.pg_attribute a
               WHERE a.attrelid = pg_catalog.to_regclass(${prefix}::text || expected.relation_name)
                 AND a.attname = expected.column_name AND NOT a.attisdropped
                 AND a.atttypid = pg_catalog.to_regtype(expected.type_name)
                 AND a.attnotnull = expected.required
             )
           ) AND NOT EXISTS (
             SELECT 1
             FROM (VALUES
               ('submission_form_finalized_idx', 'tenant_id,form_id,finalized_at,id', '0 0 1 3', NULL),
               ('submission_form_draft_activity_idx', 'tenant_id,form_id,last_saved_at,id', '0 0 0 0', '(status = ''draft''::text)'),
               ('submission_review_revision_status_order_idx', 'tenant_id,form_id,revision_id,status,created_at,id', '0 0 0 0 3 3', NULL),
               ('submission_review_outcome_order_idx', 'tenant_id,form_id,outcome_id,created_at,id', '0 0 0 3 3', '(outcome_id IS NOT NULL)'),
               ('submission_review_revision_outcome_order_idx', 'tenant_id,form_id,revision_id,outcome_id,created_at,id', '0 0 0 0 3 3', '(outcome_id IS NOT NULL)')
             ) AS expected(index_name, columns, direction, predicate)
             WHERE NOT EXISTS (
               SELECT 1 FROM pg_catalog.pg_index i
               JOIN pg_catalog.pg_class index_class ON index_class.oid = i.indexrelid
               JOIN pg_catalog.pg_am method ON method.oid = index_class.relam
               WHERE i.indexrelid = pg_catalog.to_regclass(${prefix}::text || expected.index_name)
                 AND i.indrelid = pg_catalog.to_regclass(${prefix}::text || 'submission')
                 AND i.indisvalid AND i.indisready AND method.amname = 'btree'
                 AND i.indnkeyatts = i.indnatts
                 AND i.indoption::text = expected.direction
                 AND pg_catalog.pg_get_expr(i.indpred, i.indrelid)
                   IS NOT DISTINCT FROM expected.predicate
                 AND (
                   SELECT string_agg(pg_catalog.pg_get_indexdef(i.indexrelid, position, true), ',' ORDER BY position)
                   FROM generate_series(1, i.indnkeyatts) position
                 ) = expected.columns
             )
           ) AND EXISTS (
             -- Erasing a source must unlink only the successor's migration ID.
             SELECT 1 FROM pg_catalog.pg_constraint fk
             JOIN pg_catalog.pg_attribute tenant ON tenant.attrelid = fk.conrelid AND tenant.attname = 'tenant_id'
             JOIN pg_catalog.pg_attribute collector ON collector.attrelid = fk.conrelid AND collector.attname = 'collector_id'
             JOIN pg_catalog.pg_attribute source ON source.attrelid = fk.conrelid AND source.attname = 'migrated_from_id'
             JOIN pg_catalog.pg_attribute target ON target.attrelid = fk.conrelid AND target.attname = 'id'
             WHERE fk.conrelid = pg_catalog.to_regclass(${prefix}::text || 'submission')
               AND fk.confrelid = fk.conrelid AND fk.contype = 'f' AND fk.convalidated
               AND fk.conkey = ARRAY[tenant.attnum, collector.attnum, source.attnum]
               AND fk.confkey = ARRAY[tenant.attnum, collector.attnum, target.attnum]
               AND fk.confdeltype = 'n' AND fk.confdelsetcols = ARRAY[source.attnum]
           ) AND EXISTS (
             SELECT 1 FROM pg_catalog.pg_trigger t
             WHERE t.tgrelid = pg_catalog.to_regclass(${prefix}::text || 'submission')
               AND t.tgname = 'submission_collector_occupancy' AND t.tgenabled IN ('O', 'A')
               AND t.tgtype = 29 AND t.tgqual IS NULL AND t.tgattr::text = ''
               AND t.tgfoid = pg_catalog.to_regprocedure(${prefix}::text || 'track_collector_occupancy()')
           ) AND EXISTS (
             SELECT 1 FROM pg_catalog.pg_trigger t
             JOIN pg_catalog.pg_attribute a ON a.attrelid = t.tgrelid AND a.attname = 'status'
             WHERE t.tgrelid = pg_catalog.to_regclass(${prefix}::text || 'submission')
               AND t.tgname = 'submission_finalization' AND t.tgenabled IN ('O', 'A')
               AND t.tgtype = 23 AND t.tgqual IS NULL AND t.tgattr::text = a.attnum::text
               AND t.tgfoid = pg_catalog.to_regprocedure(${prefix}::text || 'track_finalization()')
           ) AND EXISTS (
             SELECT 1 FROM pg_catalog.pg_trigger t
             JOIN pg_catalog.pg_attribute a ON a.attrelid = t.tgrelid AND a.attname = 'version'
             WHERE t.tgrelid = pg_catalog.to_regclass(${prefix}::text || 'submission')
               AND t.tgname = 'submission_save_activity' AND t.tgenabled IN ('O', 'A')
               AND t.tgtype = 19 AND t.tgattr::text = a.attnum::text
               AND t.tgfoid = pg_catalog.to_regprocedure(${prefix}::text || 'track_submission_save()')
               -- Trigger predicates refer to OLD and NEW, so pg_get_expr cannot deparse them.
               AND strpos(pg_catalog.pg_get_triggerdef(t.oid),
                 ' FOR EACH ROW WHEN ((old.version IS DISTINCT FROM new.version)) EXECUTE FUNCTION ') > 0
           ) AS has_release_baseline
    FROM ${schema}.installation WHERE singleton
  `;
}
