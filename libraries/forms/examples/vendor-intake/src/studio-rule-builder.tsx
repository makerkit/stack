import { useState } from "react";
import type { Condition } from "@makerkit/forms";
import { createStudioRuleClause } from "@makerkit/forms-client/authoring";
import type { StudioRuleOperand, StudioRuleOperator } from "@makerkit/forms-client/authoring";

interface Clause {
  readonly id: string;
  readonly operand: string;
  readonly operator: StudioRuleOperator;
  readonly value: string;
}

const labels: Record<StudioRuleOperator, string> = {
  equals: "Equals",
  present: "Has an answer",
  includes: "Includes",
  lt: "Is less than",
  lte: "Is at most",
  gt: "Is greater than",
  gte: "Is at least",
};

const scopes = { parent: "Parent row", form: "Earlier form answer", context: "Context" } as const;

function key(operand: StudioRuleOperand): string {
  return JSON.stringify([operand.reference.source ?? null, operand.reference.field]);
}

function blank(): Clause {
  return { id: crypto.randomUUID(), operand: "", operator: "present", value: "" };
}

interface BuilderProps {
  readonly operands: readonly StudioRuleOperand[];
  save(this: void, condition: Condition): void;
  cancel(this: void): void;
}

export function StudioRuleBuilder({ operands, save, cancel }: BuilderProps) {
  const [join, setJoin] = useState<"all" | "any">("all");
  const [clauses, setClauses] = useState<readonly Clause[]>(() => [blank()]);
  const byKey = new Map(operands.map((operand) => [key(operand), operand]));
  const conditions = clauses.flatMap((clause) => {
    const operand = byKey.get(clause.operand);
    if (!operand) return [];
    const condition = createStudioRuleClause(operand, clause.operator, clause.value);
    return condition ? [condition] : [];
  });

  function change(id: string, edit: Partial<Omit<Clause, "id">>): void {
    setClauses((previous) =>
      previous.map((clause) => (clause.id === id ? { ...clause, ...edit } : clause)),
    );
  }

  return (
    <section aria-label="Condition builder" className="studio-condition-builder">
      <label>
        Match
        <select
          value={join}
          onChange={(event) => setJoin(event.currentTarget.value === "any" ? "any" : "all")}
        >
          <option value="all">All conditions</option>
          <option value="any">Any condition</option>
        </select>
      </label>
      {clauses.map((clause, index) => {
        const operand = byKey.get(clause.operand);
        return (
          <fieldset key={clause.id}>
            <legend>Condition {index + 1}</legend>
            <label>
              Answer source
              <select
                value={clause.operand}
                onChange={(event) =>
                  change(clause.id, {
                    operand: event.currentTarget.value,
                    operator: "present",
                    value: "",
                  })
                }
              >
                <option value="">Choose an answer</option>
                {operands.map((candidate) => (
                  <option key={key(candidate)} value={key(candidate)}>
                    {candidate.label}
                    {candidate.reference.source ? ` · ${scopes[candidate.reference.source]}` : ""}
                  </option>
                ))}
              </select>
            </label>
            {operand ? (
              <label>
                Operator
                <select
                  value={clause.operator}
                  onChange={(event) => {
                    const operator = operand.operators.find(
                      (item) => item === event.currentTarget.value,
                    );
                    if (operator) change(clause.id, { operator, value: "" });
                  }}
                >
                  {operand.operators.map((operator) => (
                    <option key={operator} value={operator}>
                      {labels[operator]}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {operand && clause.operator !== "present" ? (
              <RuleValue
                operand={operand}
                value={clause.value}
                change={(value) => change(clause.id, { value })}
              />
            ) : null}
            {clauses.length > 1 ? (
              <button
                type="button"
                className="secondary"
                onClick={() =>
                  setClauses((previous) => previous.filter(({ id }) => id !== clause.id))
                }
              >
                Remove condition
              </button>
            ) : null}
          </fieldset>
        );
      })}
      <div className="studio-toolbar">
        <button
          type="button"
          className="secondary"
          disabled={clauses.length >= 10}
          onClick={() => setClauses((previous) => [...previous, blank()])}
        >
          Add condition
        </button>
        <button
          type="button"
          disabled={conditions.length !== clauses.length}
          onClick={() => {
            const [first] = conditions;
            if (first) save(conditions.length === 1 ? first : { op: join, conditions });
          }}
        >
          Use condition
        </button>
        <button type="button" className="secondary" onClick={cancel}>
          Cancel condition
        </button>
      </div>
    </section>
  );
}

function RuleValue({
  operand,
  value,
  change,
}: {
  readonly operand: StudioRuleOperand;
  readonly value: string;
  change(this: void, value: string): void;
}) {
  if (operand.input === "options" || operand.input === "boolean") {
    const options = operand.options ?? [
      { value: "true", label: "Yes" },
      { value: "false", label: "No" },
    ];
    return (
      <label>
        Value
        <select value={value} onChange={(event) => change(event.currentTarget.value)}>
          <option value="">Choose a value</option>
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
    );
  }
  return (
    <label>
      Value
      <input
        type={operand.input}
        value={value}
        onChange={(event) => change(event.currentTarget.value)}
      />
    </label>
  );
}
