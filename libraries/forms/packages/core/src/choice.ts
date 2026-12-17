import { conditionIssue, matches, parseCondition } from "./condition.ts";
import type { Condition, ConditionContext, ConditionValues } from "./condition.ts";
import type { DecimalFormat } from "./decimal.ts";
import {
  choiceOptionsReason,
  invalidAt,
  isRecord,
  MAX_CHOICE_OPTIONS,
  parseField,
} from "./fields.ts";
import type { Checked, ChoiceField, ChoiceOption, Field, MultiChoiceField } from "./fields.ts";

export interface ConditionalChoiceOption extends ChoiceOption {
  readonly visibleWhen?: Condition;
}

type WithConditionalOptions<T> = Omit<T, "options"> & {
  readonly options: readonly ConditionalChoiceOption[];
};

export type ConditionalField =
  | Exclude<Field, ChoiceField | MultiChoiceField>
  | WithConditionalOptions<ChoiceField>
  | WithConditionalOptions<MultiChoiceField>;

export function parseConditionalField(
  input: Record<string, unknown>,
  context: ConditionContext,
  path: readonly string[],
): Checked<ConditionalField> {
  if (input.type !== "choice" && input.type !== "multi_choice") {
    const field = parseField(input);
    if (field?.type === "lookup" || field?.type === "multi_lookup") {
      for (const [index, binding] of (field.bindings ?? []).entries()) {
        const parent = context.earlier.get(binding.field);
        if (parent !== "choice" && parent !== "lookup")
          return invalidAt([...path, "bindings", String(index), "field"]);
      }
    }
    return field ? { ok: true, value: field } : invalidAt(path);
  }

  const { options } = input;
  const optionsPath = [...path, "options"];
  if (!Array.isArray(options) || options.length < 2 || options.length > MAX_CHOICE_OPTIONS) {
    return invalidAt(optionsPath, choiceOptionsReason(input));
  }

  const optionContext = { ...context, chargeLegacyEquality: true };
  const rules = new Map<number, Condition>();
  const base: Record<string, unknown>[] = [];
  for (const [index, raw] of options.entries()) {
    const optionPath = [...optionsPath, String(index)];
    if (!isRecord(raw)) return invalidAt(optionPath);

    const { visibleWhen, ...option } = raw;
    if (visibleWhen !== undefined) {
      const rule = parseCondition(visibleWhen, optionContext);
      if (!rule) return conditionIssue(visibleWhen, optionContext, [...optionPath, "visibleWhen"]);
      rules.set(index, rule);
    }
    base.push(option);
  }

  const parsed = parseField({ ...input, options: base });
  if (!parsed || (parsed.type !== "choice" && parsed.type !== "multi_choice")) {
    return invalidAt(path);
  }
  if (rules.size === 0) return { ok: true, value: parsed };

  const parsedOptions = parsed.options.map((option, index) => {
    const rule = rules.get(index);
    return rule ? { ...option, visibleWhen: rule } : option;
  });
  return { ok: true, value: { ...parsed, options: parsedOptions } };
}

export function hasConditionalOptions(options: readonly ConditionalChoiceOption[]): boolean {
  return options.some((option) => option.visibleWhen !== undefined);
}

export function resolveChoiceOptions(
  options: readonly ConditionalChoiceOption[],
  answers: ReadonlyMap<string, unknown>,
  decimals: ReadonlyMap<string, DecimalFormat>,
  context?: ConditionValues,
): readonly ConditionalChoiceOption[] {
  return options.filter(
    (option) => !option.visibleWhen || matches(option.visibleWhen, answers, decimals, context),
  );
}
