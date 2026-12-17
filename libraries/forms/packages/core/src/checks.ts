import { evaluateCondition, parseCondition } from "./condition.ts";
import type {
  Condition,
  ConditionContext,
  ConditionValues,
  UnresolvedConditionInput,
} from "./condition.ts";
import type { DecimalFormat } from "./decimal.ts";
import { hasOnly, isFieldId, isRecord } from "./fields.ts";
import type { AnswerValue, Checked, Issue } from "./fields.ts";

const MAX_CHECKS_PER_SCOPE = 10;

export interface CheckTrace {
  readonly checkId: string;
  readonly path: readonly string[];
  readonly result: "passed" | "failed" | "skipped" | "unresolved";
  readonly blocking: boolean;
  readonly inputs?: readonly UnresolvedConditionInput[];
}

export interface AnswerCheck {
  /** Treat unknown applicability or assertion results as a failure. Defaults to skipping. */
  readonly onUnresolved?: "fail";
  readonly id: string;
  readonly assert: Condition;
  readonly when?: Condition;
  readonly fieldId?: string;
}

export function parseChecks(
  input: unknown,
  conditions: ConditionContext,
  fields: readonly { readonly id: string }[],
  path: readonly string[],
): Checked<readonly AnswerCheck[]> {
  if (!Array.isArray(input) || input.length > MAX_CHECKS_PER_SCOPE) {
    return { ok: false, issues: [{ code: "invalid", path }] };
  }

  const ids = new Set<string>();
  const checks: AnswerCheck[] = [];
  const allowedKeys = ["id", "assert", "when", "fieldId", "onUnresolved"];
  for (const [index, raw] of (input as unknown[]).entries()) {
    const rulePath = [...path, String(index)];
    if (!isRecord(raw) || !hasOnly(raw, allowedKeys) || !isFieldId(raw.id)) {
      return { ok: false, issues: [{ code: "invalid", path: rulePath }] };
    }
    if (ids.has(raw.id)) {
      return { ok: false, issues: [{ code: "duplicate", path: [...rulePath, "id"] }] };
    }

    if (raw.onUnresolved !== undefined && raw.onUnresolved !== "fail")
      return { ok: false, issues: [{ code: "invalid", path: [...rulePath, "onUnresolved"] }] };
    const { id, fieldId } = raw;
    if (
      fieldId !== undefined &&
      (!isFieldId(fieldId) || !fields.some((field) => field.id === fieldId))
    ) {
      return { ok: false, issues: [{ code: "unknown_field", path: [...rulePath, "fieldId"] }] };
    }

    const assertion = parseCondition(raw.assert, conditions);
    if (!assertion)
      return { ok: false, issues: [{ code: "invalid", path: [...rulePath, "assert"] }] };

    const when = raw.when === undefined ? undefined : parseCondition(raw.when, conditions);
    if (when === null)
      return { ok: false, issues: [{ code: "invalid", path: [...rulePath, "when"] }] };

    ids.add(id);
    checks.push({
      id,
      assert: assertion,
      ...(raw.onUnresolved && { onUnresolved: raw.onUnresolved }),
      ...(when && { when }),
      ...(fieldId && { fieldId }),
    });
  }
  return { ok: true, value: checks };
}

export function appendCheckIssues(
  checks: readonly AnswerCheck[],
  scope: {
    readonly answers: ReadonlyMap<string, AnswerValue>;
    readonly decimals: ReadonlyMap<string, DecimalFormat>;
    readonly context?: ConditionValues;
    readonly fieldIds: readonly string[];
    readonly fieldPath: readonly string[];
    readonly fallbackPath: readonly string[];
  },
  issues: Issue[],
): void {
  const { answers, decimals, context, fieldIds, fieldPath, fallbackPath } = scope;
  for (const check of checks) {
    const path = check.fieldId ? [...fieldPath, check.fieldId] : fallbackPath;
    const trace = context?.checkTrace;
    const inputs: UnresolvedConditionInput[] | undefined = trace ? [] : undefined;
    let result: CheckTrace["result"] = "skipped";
    if (!check.fieldId || fieldIds.includes(check.fieldId)) {
      const enabled = check.when
        ? evaluateCondition(check.when, answers, decimals, context, inputs)
        : true;
      if (enabled === undefined) result = "unresolved";
      if (enabled) {
        const passed = evaluateCondition(check.assert, answers, decimals, context, inputs);
        if (passed === undefined) result = "unresolved";
        else result = passed ? "passed" : "failed";
      }
    }

    const blocking =
      result === "failed" || (result === "unresolved" && check.onUnresolved === "fail");
    if (blocking) issues.push({ code: "check_failed", path, checkId: check.id });
    trace?.push({ checkId: check.id, path, result, blocking, ...(inputs?.length && { inputs }) });
  }
}

/** Portable validation criteria, bound to a field when authoring a check. */
export type FieldPredicate = WithoutReference<Extract<Condition, { readonly field: string }>>;
type WithoutReference<T> = T extends unknown ? Omit<T, "source" | "field"> : never;

/**
 * Compile a reusable predicate into ordinary versioned checks. The rule and any
 * application-specific parameter handling run at authoring time only.
 */
export function defineFieldRule<const Criteria extends FieldPredicate>(criteria: Criteria) {
  return function bind<
    const Id extends string,
    const Field extends string,
    const When extends Condition = never,
  >(
    id: Id,
    field: Field,
    settings?: { readonly when?: When; readonly onUnresolved?: "fail" },
  ): {
    readonly id: Id;
    readonly fieldId: Field;
    readonly assert: Criteria & { readonly field: Field };
    readonly when?: NoInfer<When>;
    readonly onUnresolved?: "fail";
  } {
    return {
      ...settings,
      id,
      fieldId: field,
      assert: { ...criteria, field },
    } as const;
  };
}
