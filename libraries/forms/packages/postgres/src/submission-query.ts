import { FormsError } from "@makerkit/forms";
import type {
  ReviewStoreQuery,
  ReviewOrder,
  ReviewMeasure,
  AnswerFilter,
  AnswerRangeFilter,
  RepeatAnswerFilter,
  FormsSession,
  SubmissionQuery,
  SubmissionFilters,
} from "@makerkit/forms";
import { sql, joinSql } from "@makerkit/stack-kit/sql";
import type { SqlFragment } from "@makerkit/stack-kit/sql";
import { and, jsonb, utcTimestamp } from "./sql.ts";

const rangeOperators = {
  lt: sql`<`,
  lte: sql`<=`,
  gt: sql`>`,
  gte: sql`>=`,
};

const decimalPattern = "^-?(0|[1-9][0-9]*)([.][0-9]+)?$";
const dayOneToThirty = "(0[1-9]|[12][0-9]|30)";
const isoDatePattern =
  "^[0-9]{4}-(02-(0[1-9]|[12][0-9])|" +
  `(04|06|09|11)-${dayOneToThirty}|(01|03|05|07|08|10|12)-(${dayOneToThirty}|31))$`;

function dateRangeOperand(json: SqlFragment, text: SqlFragment): SqlFragment {
  const year = sql`substring(${text}, 1, 4)`;
  return sql`
    CASE WHEN jsonb_typeof(${json}) = 'string'
               AND char_length(${text}) = 10
               AND ${text} ~ ${isoDatePattern}
               AND ${year} <> '0000'
      THEN CASE WHEN right(${text}, 5) <> '02-29'
                     OR (${year}::integer % 4 = 0
                         AND (${year}::integer % 100 <> 0 OR ${year}::integer % 400 = 0))
        THEN ${text}
      END
    END
  `;
}

function timeRangeOperand(json: SqlFragment, text: SqlFragment): SqlFragment {
  const pattern = "^(0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$";
  return sql`
    CASE WHEN jsonb_typeof(${json}) = 'string'
               AND char_length(${text}) = 5
               AND ${text} ~ ${pattern}
      THEN ${text}
    END
  `;
}

function answerParts(
  answers: SqlFragment,
  field: { readonly fieldId: string; readonly customValue?: true },
) {
  const json = sql`(${answers} -> ${field.fieldId}::text)`;
  if (field.customValue)
    return { json: sql`(${json} -> 'value')`, text: sql`(${json} ->> 'value')` };
  return { json, text: sql`(${answers} ->> ${field.fieldId}::text)` };
}

function answerOperand(by: Exclude<ReviewOrder["by"], string>, answers: SqlFragment) {
  const { valueType } = by;
  const { json, text } = answerParts(answers, by);
  if (valueType === "text")
    return sql`(CASE WHEN jsonb_typeof(${json})='string' THEN ${text} END) COLLATE "C"`;
  if (valueType === "date" || valueType === "time") {
    const operand =
      valueType === "date" ? dateRangeOperand(json, text) : timeRangeOperand(json, text);
    return sql`(${operand}) COLLATE "C"`;
  }
  const numeric =
    valueType === "number"
      ? sql`jsonb_typeof(${json})='number'`
      : sql`jsonb_typeof(${json})='string' AND char_length(${text})<=41 AND ${text} ~ ${decimalPattern}`;
  return sql`CASE WHEN ${numeric} THEN ${text}::numeric END`;
}

function answerRangePredicate(filter: AnswerRangeFilter, answers: SqlFragment): SqlFragment {
  const operand = answerOperand(filter, answers);
  const operator = rangeOperators[filter.op];
  if (filter.valueType === "date" || filter.valueType === "time")
    return sql`${operand} ${operator} ${filter.value}::text`;
  return sql`${operand} ${operator} ${filter.value}::numeric`;
}

function answerPredicate(filter: AnswerFilter, answers: SqlFragment): SqlFragment {
  if ("valueType" in filter) return answerRangePredicate(filter, answers);

  const { op, value } = filter;
  const { json, text } = answerParts(answers, filter);
  if (op === "contains") {
    return sql`
      jsonb_typeof(${json}) = 'string'
      AND strpos(lower(${text}), lower(${value}::text)) > 0
    `;
  }
  if (op === "includes") {
    return sql`${json} @> ${jsonb([value])}`;
  }
  return sql`${json} = ${jsonb(value)}`;
}

function repeatAnswerPredicate(filter: RepeatAnswerFilter): SqlFragment {
  function atPath(answers: SqlFragment, depth: number): SqlFragment {
    const segment = filter.path[depth];
    if (!segment)
      throw new FormsError("INVALID_REQUEST", "A repeat answer filter requires a path.");

    const group = sql`(${answers} -> ${segment.groupId}::text)`;
    const values = sql`(item.value -> 'values')`;
    const clauses: SqlFragment[] = [];
    if (segment.itemId !== undefined) {
      clauses.push(sql`(item.value ->> 'id') = ${segment.itemId}`);
    }
    if (depth + 1 < filter.path.length) {
      clauses.push(atPath(values, depth + 1));
    } else {
      for (const answer of filter.answers) clauses.push(answerPredicate(answer, values));
    }

    return sql`
      EXISTS (
        SELECT 1
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(${group}) = 'array' THEN ${group} ELSE '[]'::jsonb END
        ) AS item(value)
        WHERE ${and(clauses)}
      )
    `;
  }

  return atPath(sql`s.answers`, 0);
}

export function submissionPredicates(
  schema: SqlFragment,
  tenantId: string,
  filters: SubmissionFilters,
  after?: SubmissionQuery["after"],
): SqlFragment[] {
  const clauses = [sql`s.tenant_id = ${tenantId}`, sql`s.form_id = ${filters.formId}`];
  if (filters.status !== undefined) clauses.push(sql`s.status = ${filters.status}`);
  if (filters.revisionId !== undefined) clauses.push(sql`s.revision_id = ${filters.revisionId}`);
  if (filters.outcomeId !== undefined) clauses.push(sql`s.outcome_id = ${filters.outcomeId}`);
  if (filters.finalizedFrom)
    clauses.push(sql`s.finalized_at>=${filters.finalizedFrom}::timestamptz`);
  if (filters.finalizedBefore)
    clauses.push(sql`s.finalized_at<${filters.finalizedBefore}::timestamptz`);
  if (filters.createdFrom !== undefined) {
    clauses.push(sql`s.created_at >= ${filters.createdFrom}::timestamptz`);
  }
  if (filters.createdBefore !== undefined) {
    clauses.push(sql`s.created_at < ${filters.createdBefore}::timestamptz`);
  }
  if (filters.checkpointStepId !== undefined) {
    clauses.push(sql`
      EXISTS (
        SELECT 1
        FROM ${schema}.submission_checkpoint AS checkpoint
        WHERE checkpoint.tenant_id = s.tenant_id
          AND checkpoint.submission_id = s.id
          AND checkpoint.step_id = ${filters.checkpointStepId}
      )
    `);
  }
  for (const answer of filters.answers ?? []) {
    clauses.push(answerPredicate(answer, sql`s.answers`));
  }
  if (filters.anyAnswers?.length) {
    const choices = filters.anyAnswers.map((answer) => answerPredicate(answer, sql`s.answers`));
    clauses.push(sql`(${joinSql(choices, sql` OR `)})`);
  }
  for (const repeat of filters.repeatAnswers ?? []) {
    clauses.push(repeatAnswerPredicate(repeat));
  }
  if (after) {
    clauses.push(sql`(s.created_at, s.id) < (${after.createdAt}::timestamptz, ${after.id}::uuid)`);
  }
  return clauses;
}

function selectExportAnswers(fields: readonly string[] | undefined): SqlFragment {
  if (fields === undefined) return sql`s.answers`;
  if (fields.length === 0) return sql`'{}'::jsonb`;

  return sql`(
    SELECT coalesce(jsonb_object_agg(field_id, s.answers -> field_id), '{}'::jsonb)
    FROM jsonb_array_elements_text(${jsonb(fields)}) AS allowed(field_id)
    WHERE jsonb_typeof(s.answers) = 'object'
      AND s.answers ? field_id
  )`;
}

const defaultExportPageBytes = 2 * 1024 * 1024;

export function exportPageStatement(
  schema: SqlFragment,
  ...[tenantId, input, projection]: Parameters<FormsSession<unknown>["listSubmissionsForExport"]>
): SqlFragment {
  const { limit, maxBatchBytes = defaultExportPageBytes } = input;
  const filters = and(submissionPredicates(schema, tenantId, input.filters, input.after));
  const answers = selectExportAnswers(projection.answerRootFields);
  const context = projection.includeContext ? sql`s.context` : sql`NULL::jsonb`;
  const scores = projection.includePrivateScores ? sql`score.scores` : sql`NULL::jsonb`;
  const scoreJoin = projection.includePrivateScores
    ? sql`
        LEFT JOIN ${schema}.submission_score AS score
          ON score.tenant_id = s.tenant_id AND score.submission_id = s.id
      `
    : sql``;
  const submissionByCandidate = sql`
    JOIN ${schema}.submission AS s ON s.tenant_id = ${tenantId} AND s.id = candidate.id
    ${scoreJoin}
  `;

  // Walk ordered candidate IDs up to the first overflow. Large JSON values are
  // measured in PostgreSQL and only selected for transport if they fit the page.
  return sql`
    WITH RECURSIVE candidates AS MATERIALIZED (
      SELECT s.id, row_number() OVER (ORDER BY s.created_at DESC, s.id DESC) AS position
      FROM ${schema}.submission AS s
      WHERE ${filters}
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT ${limit}
    ),
    page(position, payload_bytes) AS (
      VALUES (0::bigint, 0::bigint)
      UNION ALL
      SELECT candidate.position,
             page.payload_bytes + 512
               + COALESCE(octet_length((${answers})::text), 0)
               + COALESCE(octet_length((${context})::text), 0)
               + COALESCE(octet_length((${scores})::text), 0)
      FROM page
      JOIN candidates AS candidate ON candidate.position = page.position + 1
      ${submissionByCandidate}
      WHERE page.payload_bytes < ${maxBatchBytes}::bigint
    )
    SELECT s.id, s.form_id, s.revision_id, s.version, s.status, s.outcome_id,
           ${answers} AS answers, ${context} AS context, ${scores} AS private_scores,
           ${utcTimestamp(sql`s.created_at`)} AS created_at
    FROM page
    JOIN candidates AS candidate ON candidate.position = page.position
    ${submissionByCandidate}
    WHERE page.position = 1 OR page.payload_bytes <= ${maxBatchBytes}::bigint
    ORDER BY page.position
  `;
}

function reviewSortKey(by: ReviewOrder["by"]) {
  if (by === "createdAt") return sql`s.created_at`;
  if (by === "finalizedAt") return sql`s.finalized_at`;
  return answerOperand(by, sql`s.answers`);
}

export function reviewStatement(schema: SqlFragment, tenantId: string, query: ReviewStoreQuery) {
  const { order, filters, after } = query;
  const direction = order.direction === "asc" ? sql`ASC` : sql`DESC`;
  const comparator = order.direction === "asc" ? sql`>` : sql`<`;
  const key = reviewSortKey(order.by);
  // Resolve the signed row version in this statement's snapshot. Sort values
  // can contain personal data and never travel in the cursor.
  const anchor = after
    ? sql`
    , anchor AS MATERIALIZED (
      SELECT sort_key,id FROM candidates WHERE id=${after.id} AND version=${after.version}
    )
  `
    : sql``;
  const seek = after
    ? sql`
    CROSS JOIN anchor a
    WHERE s.sort_key ${comparator} a.sort_key
       OR (s.sort_key IS NULL AND a.sort_key IS NOT NULL)
       OR (s.sort_key IS NOT DISTINCT FROM a.sort_key AND s.id ${comparator} a.id)
  `
    : sql``;
  // An empty page and a deleted or edited anchor have different meanings.
  const missing = after
    ? sql`
    UNION ALL SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL
    WHERE NOT EXISTS(SELECT 1 FROM anchor)
  `
    : sql``;
  return sql`
    WITH candidates AS NOT MATERIALIZED (
      SELECT s.*, ${key} AS sort_key FROM ${schema}.submission s
      WHERE ${and(submissionPredicates(schema, tenantId, filters))}
    ) ${anchor}
    SELECT id,form_id,revision_id,version,status,outcome_id,created_at,finalized_at,answers FROM (
    (SELECT s.id,s.form_id,s.revision_id,s.version,s.status,s.outcome_id,s.sort_key,
            ${utcTimestamp(sql`s.created_at`)} AS created_at,
            ${utcTimestamp(sql`s.finalized_at`)} AS finalized_at,
            ${selectExportAnswers(query.answerRootFields)} AS answers
     FROM candidates s ${seek}
     ORDER BY s.sort_key ${direction} NULLS LAST,s.id ${direction}
     LIMIT ${query.limit})
    ${missing}
    ) AS page
    ORDER BY sort_key ${direction} NULLS LAST,id ${direction}
  `;
}

export function aggregateStatement(
  schema: SqlFragment,
  tenantId: string,
  filters: SubmissionFilters,
  measure?: ReviewMeasure,
) {
  const value = measure ? answerOperand(measure, sql`s.answers`) : sql`NULL::numeric`;
  return sql`
    SELECT count(*) AS total,
           count(*) FILTER (WHERE status='finalized') AS finalized,
           count(finalized_at) AS timed,
           avg(extract(epoch FROM finalized_at-created_at)*1000)::float8 AS mean_ms,
           count(amount) AS measured,
           sum(amount)::text AS total_amount,min(amount)::text AS minimum,
           max(amount)::text AS maximum,avg(amount)::text AS mean
    FROM (
      SELECT s.status,s.created_at,s.finalized_at,${value} AS amount
      FROM ${schema}.submission s
      WHERE ${and(submissionPredicates(schema, tenantId, filters))}
    ) AS selected
  `;
}
