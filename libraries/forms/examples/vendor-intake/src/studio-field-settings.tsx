import { useState } from "react";
import type { FormEvent } from "react";
import type {
  Condition,
  ConditionalChoiceOption,
  FlowDefinition,
  FlowField,
} from "@makerkit/forms";
import {
  listStudioConditionSources,
  listStudioRuleOperands,
} from "@makerkit/forms-client/authoring";
import type { StudioCommand, StudioFieldAddress } from "@makerkit/forms-client/authoring";
import { StudioRuleBuilder } from "./studio-rule-builder.tsx";

export function StudioFieldSettings({
  definition,
  target,
  field,
  change,
  pending,
}: {
  readonly definition: FlowDefinition;
  readonly target: StudioFieldAddress;
  readonly field: FlowField;
  change(this: void, commands: readonly StudioCommand[]): boolean;
  pending(this: void, value: boolean): void;
}) {
  const sources = listStudioConditionSources(definition, target);
  const simple =
    field.visibleWhen && "equals" in field.visibleWhen && field.visibleWhen.source === undefined
      ? field.visibleWhen
      : undefined;
  const canEditRule =
    !field.visibleWhen || (simple && sources.some(({ field: id }) => id === simple.field));
  const [source, setSource] = useState(simple?.field ?? "");
  const [match, setMatch] = useState(simple ? JSON.stringify(simple.equals) : "");
  const [label, setLabel] = useState(field.label);
  const [fieldId, setFieldId] = useState(field.id);
  const [required, setRequired] = useState("required" in field && field.required === true);
  const writable = field.type !== "calculated" && field.type !== "calculated_decimal";
  const choice = field.type === "choice" || field.type === "multi_choice";
  const [choices, setChoices] = useState<readonly ConditionalChoiceOption[]>(
    choice ? field.options : [],
  );
  const [optionIds, setOptionIds] = useState<Readonly<Record<string, string>>>({});
  const originalVisibility = field.visibleWhen ? JSON.stringify(field.visibleWhen, null, 2) : "";
  const originalRequiredness =
    "requiredWhen" in field && field.requiredWhen
      ? JSON.stringify(field.requiredWhen, null, 2)
      : "";
  const [visibilityJson, setVisibilityJson] = useState(originalVisibility);
  const [requiredJson, setRequiredJson] = useState(originalRequiredness);
  const [ruleError, setRuleError] = useState("");
  const [building, setBuilding] = useState<"visibility" | "requiredness" | null>(null);
  const operands = listStudioRuleOperands(definition, target);
  const visibilityEdited = visibilityJson !== originalVisibility;
  const options = sources.find(({ field: id }) => id === source)?.options ?? [];
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = options.find((option) => JSON.stringify(option.value) === match);
    let rule: Condition | undefined = value ? { field: source, equals: value.value } : undefined;
    let requiredWhen = "requiredWhen" in field ? field.requiredWhen : undefined;
    try {
      if (visibilityEdited) rule = parseRule(visibilityJson);
      if (requiredJson !== originalRequiredness) requiredWhen = parseRule(requiredJson);
    } catch {
      setRuleError("Enter a condition object or clear the rule.");
      return;
    }
    setRuleError("");

    const next = { ...field, label: label.trim() };
    if (canEditRule || visibilityEdited) {
      if (rule) next.visibleWhen = rule;
      else delete next.visibleWhen;
    }
    if (writable) {
      Object.assign(next, { required });
      if (requiredWhen) Object.assign(next, { requiredWhen });
      else if ("requiredWhen" in next) delete next.requiredWhen;
    }
    if (choice) Object.assign(next, { options: choices });
    const commands: StudioCommand[] = [{ type: "field.replace", target, field: next }];
    for (const option of choices) {
      const id = Object.hasOwn(optionIds, option.id) ? optionIds[option.id] : undefined;
      if (id && id !== option.id)
        commands.push({ type: "option.rename", target, optionId: option.id, id });
    }
    if (fieldId !== field.id) commands.push({ type: "field.rename", target, id: fieldId });
    if (change(commands)) pending(false);
  }

  const showSimpleRule = canEditRule && sources.length > 0;

  return (
    <form onSubmit={submit} onChange={() => pending(true)}>
      <h2>Field settings</h2>
      <label>
        Field label
        <input
          value={label}
          onChange={(event) => setLabel(event.currentTarget.value)}
          required
          maxLength={120}
        />
      </label>
      {showSimpleRule ? (
        <>
          <label>
            Show when
            <select
              value={source}
              disabled={visibilityEdited}
              data-studio-property="visibleWhen"
              onChange={(event) => {
                setSource(event.currentTarget.value);
                setMatch("");
              }}
            >
              <option value="">Always</option>
              {sources.map((item) => (
                <option key={item.field} value={item.field}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          {source ? (
            <label>
              Answer is
              <select
                value={match}
                required
                disabled={visibilityEdited}
                onChange={(event) => setMatch(event.currentTarget.value)}
              >
                <option value="">Choose an answer</option>
                {options.map((option) => (
                  <option key={JSON.stringify(option.value)} value={JSON.stringify(option.value)}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </>
      ) : null}
      {!showSimpleRule && field.visibleWhen ? (
        <p className="studio-muted">This field has a visibility rule with advanced settings.</p>
      ) : null}
      {writable ? (
        <label className="check">
          <input
            type="checkbox"
            checked={required}
            onChange={(event) => setRequired(event.currentTarget.checked)}
          />{" "}
          Required when visible
        </label>
      ) : null}
      {operands.length ? (
        <section aria-label="Guided rules" className="studio-rule-settings">
          <h3>Rules</h3>
          {building ? (
            <StudioRuleBuilder
              operands={operands}
              save={(condition) => {
                const json = JSON.stringify(condition, null, 2);
                if (building === "visibility") setVisibilityJson(json);
                else setRequiredJson(json);
                setBuilding(null);
                pending(true);
              }}
              cancel={() => setBuilding(null)}
            />
          ) : (
            <div className="studio-toolbar">
              <button type="button" className="secondary" onClick={() => setBuilding("visibility")}>
                Build visibility rule
              </button>
              {writable ? (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setBuilding("requiredness")}
                >
                  Build requiredness rule
                </button>
              ) : null}
            </div>
          )}
        </section>
      ) : null}
      {choice ? (
        <fieldset>
          <legend>Options</legend>
          {choices.map((option, index) => (
            <div className="studio-choice-setting" key={option.id}>
              <label>
                Option {index + 1}
                <input
                  value={option.label}
                  data-studio-property="options"
                  data-studio-index={index}
                  required
                  maxLength={120}
                  onChange={(event) => {
                    const label = event.currentTarget.value;
                    setChoices((current) =>
                      current.map((entry) =>
                        entry.id === option.id ? { ...entry, label } : entry,
                      ),
                    );
                  }}
                />
              </label>
              <details>
                <summary>Option {index + 1} identifier</summary>
                <label>
                  Option {index + 1} ID
                  <input
                    value={Object.hasOwn(optionIds, option.id) ? optionIds[option.id] : option.id}
                    required
                    maxLength={64}
                    pattern={String.raw`[A-Za-z][A-Za-z0-9_\-]*`}
                    onChange={(event) => {
                      const id = event.currentTarget.value;
                      setOptionIds((previous) => ({ ...previous, [option.id]: id }));
                    }}
                  />
                </label>
              </details>
              <button
                type="button"
                className="secondary"
                disabled={choices.length <= 2}
                onClick={() => {
                  setChoices((current) => current.filter(({ id }) => id !== option.id));
                  pending(true);
                }}
              >
                Remove option {index + 1}
              </button>
            </div>
          ))}
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setChoices((current) => [
                ...current,
                { id: `option-${crypto.randomUUID()}`, label: `Option ${current.length + 1}` },
              ]);
              pending(true);
            }}
          >
            Add option
          </button>
        </fieldset>
      ) : null}
      <details className="studio-advanced-rules">
        <summary>Advanced settings</summary>
        <label>
          Field ID
          <input
            value={fieldId}
            required
            maxLength={64}
            pattern={String.raw`[A-Za-z][A-Za-z0-9_\-]*`}
            onChange={(event) => setFieldId(event.currentTarget.value)}
          />
        </label>
        <p className="studio-muted">Changing an ID can affect exports and external mappings.</p>
        <label>
          Visibility condition JSON
          <textarea
            value={visibilityJson}
            data-studio-property="visibleWhen"
            maxLength={16000}
            onChange={(event) => setVisibilityJson(event.currentTarget.value)}
          />
        </label>
        {writable ? (
          <label>
            Requiredness condition JSON
            <textarea
              value={requiredJson}
              maxLength={16000}
              data-studio-property="requiredWhen"
              onChange={(event) => setRequiredJson(event.currentTarget.value)}
            />
          </label>
        ) : null}
        {ruleError ? <p role="alert">{ruleError}</p> : null}
      </details>
      <div className="studio-inspector-actions">
        <button type="submit" disabled={!!building}>
          Apply settings
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => change([{ type: "field.remove", target }])}
        >
          Remove field
        </button>
      </div>
    </form>
  );
}

function parseRule(input: string): Condition | undefined {
  if (!input.trim()) return undefined;
  const value: unknown = JSON.parse(input);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Expected a condition object.");
  }
  // The core authoring command validates the DSL against the field's scope.
  return value as Condition;
}
