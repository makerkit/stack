import { useState } from "react";
import type {
  AnswerValue,
  ContextField,
  ContextValues,
  FieldAnswer,
  FlowDefinition,
} from "@makerkit/forms";
import { previewStudioFinalization } from "@makerkit/forms-client/authoring";
import type { StudioScenario } from "@makerkit/forms-client/authoring";
import { ApplicantInput } from "./applicant-inputs.tsx";

function contextAnswer(value: AnswerValue | undefined): FieldAnswer | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value) && value.every((entry): entry is string => typeof entry === "string"))
    return value;
  return undefined;
}

export function SampleContext({
  fields,
  values,
  update,
}: {
  readonly fields: readonly ContextField[];
  readonly values: ContextValues;
  update(this: void, id: string, value: FieldAnswer | undefined): void;
}) {
  const [labels] = useState(() => new Map<string, string>());
  if (!fields.length) return null;

  return (
    <section className="studio-rule-settings" aria-label="Sample context">
      <h3>Sample context</h3>
      {fields.map((field) => {
        const id = `sample-context-${field.id}`;
        const options =
          field.type === "choice" || field.type === "multi_choice" ? field.options : undefined;
        return (
          <div className="field" key={field.id}>
            <label htmlFor={id}>{field.label}</label>
            <ApplicantInput
              view={{
                type: "field",
                path: [field.id],
                field,
                required: false,
                ...(options && { options }),
              }}
              input={{
                id,
                required: false,
                "aria-invalid": undefined,
                "aria-describedby": undefined,
                onBlur() {},
              }}
              value={values[field.id]}
              fieldLabel={field.label}
              lookupLabels={labels}
              upload={() => {}}
              filename={() => ""}
              changed={(value) => update(field.id, contextAnswer(value))}
            />
          </div>
        );
      })}
    </section>
  );
}

type CompletionResult = ReturnType<typeof previewStudioFinalization>;

export function SampleCompletion({
  definition,
  scenario,
}: {
  readonly definition: FlowDefinition;
  readonly scenario: StudioScenario;
}) {
  const [checked, setChecked] = useState<{
    readonly definition: FlowDefinition;
    readonly scenario: StudioScenario;
    readonly result: CompletionResult;
  } | null>(null);
  const result =
    checked?.definition === definition && checked.scenario === scenario ? checked.result : null;

  return (
    <section className="studio-rule-settings" aria-label="Simulated completion">
      <h3>Simulate completion</h3>
      <p className="studio-muted">
        Check final answers, outcome, and private scores. Provider checks and acceptance policies
        run on live submissions.
      </p>
      <button
        type="button"
        className="secondary"
        onClick={() =>
          setChecked({
            definition,
            scenario,
            result: previewStudioFinalization(definition, {
              answers: scenario.answers,
              context: scenario.context,
            }),
          })
        }
      >
        Check completion
      </button>
      {result?.ok === false ? (
        <ul className="studio-rule-list">
          {result.issues.map((issue, index) => (
            <li key={index}>
              {issue.code.replaceAll("_", " ")} · {issue.path.join(" / ") || "Form"}
            </li>
          ))}
        </ul>
      ) : null}
      {result?.ok ? (
        <div role="region" aria-label="Completion result">
          <p>Answers are complete.</p>
          {result.value.outcomeId ? (
            <p>
              Outcome:{" "}
              {definition.outcomes?.find(({ id }) => id === result.value.outcomeId)?.label ??
                result.value.outcomeId}
            </p>
          ) : null}
          {Object.keys(result.value.privateScores).length ? (
            <dl>
              {Object.entries(result.value.privateScores).map(([id, score]) => (
                <div key={id}>
                  <dt>{id}</dt>
                  <dd>{score}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
