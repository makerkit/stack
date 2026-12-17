import { useState, useSyncExternalStore } from "react";
import type { Answers, AnswerValue, FlowDefinition, FlowField, Issue } from "@makerkit/forms";
import { projectFormStep } from "@makerkit/forms-client";
import type { FormAnswerPath, FormRenderField, RepeatEdit } from "@makerkit/forms-client";
import {
  inspectStudioFieldDecisions,
  previewStudioDefinition,
} from "@makerkit/forms-client/authoring";
import type { StudioScenarios } from "@makerkit/forms-client/authoring";
import { ApplicantInput } from "./applicant-inputs.tsx";
import { controlId, stepTitle } from "./fields.ts";
import { SampleCompletion, SampleContext } from "./studio-simulation-settings.tsx";

export function sampleStudioAnswers(definition: FlowDefinition): Answers {
  return fixture(definition.steps.flatMap((step) => step.fields));
}

function fixture(fields: readonly FlowField[]): Answers {
  const answers: Record<string, AnswerValue> = {};
  for (const field of fields) {
    if (field.type === "repeat") {
      answers[field.id] = [{ id: "sample", values: fixture(field.fields) }];
    }
  }
  return answers;
}

function PreviewField({
  node,
  issues,
  change,
  editRepeat,
}: {
  readonly node: FormRenderField;
  readonly issues: readonly Issue[];
  change(this: void, path: FormAnswerPath, value: AnswerValue | undefined): void;
  editRepeat(this: void, path: FormAnswerPath, edit: RepeatEdit): void;
}) {
  const [labels] = useState(() => new Map<string, string>());
  const id = `preview-${controlId(node.path)}`;
  if (node.field.type === "repeat") {
    const { field } = node;
    const rows = node.rows ?? [];
    return (
      <fieldset>
        <legend>{field.label}</legend>
        {rows.map((row, index) => (
          <div key={row.id} className="studio-sample-row">
            {row.fields.map((child) => (
              <PreviewField
                key={child.field.id}
                node={child}
                issues={issues}
                change={change}
                editRepeat={editRepeat}
              />
            ))}
            <button
              type="button"
              className="secondary"
              onClick={() => editRepeat(node.path, { op: "remove", itemId: row.id })}
            >
              Remove sample {field.label} row {index + 1}
            </button>
          </div>
        ))}
        <button
          type="button"
          className="secondary"
          disabled={rows.length >= field.maxItems}
          onClick={() =>
            editRepeat(node.path, { op: "append", item: { id: crypto.randomUUID(), values: {} } })
          }
        >
          Add sample {field.label} row
        </button>
      </fieldset>
    );
  }

  const missing = issues.some(
    (issue) => issue.code === "required" && controlId(issue.path) === controlId(node.path),
  );
  return (
    <div className="field">
      <label htmlFor={id}>
        {node.field.label}
        {node.required ? " *" : ""}
      </label>
      {node.field.type === "attachment" ||
      node.field.type === "lookup" ||
      node.field.type === "multi_lookup" ? (
        <p className="studio-muted">Uses a live provider in the published form.</p>
      ) : (
        <ApplicantInput
          view={node}
          input={{
            id,
            required: node.required,
            "aria-invalid": missing || undefined,
            "aria-describedby": missing ? `${id}-issue` : undefined,
            onBlur() {},
          }}
          fieldLabel={node.field.label}
          value={node.value}
          lookupLabels={labels}
          upload={() => {}}
          filename={() => ""}
          changed={(value) => change(node.path, value)}
        />
      )}
      {missing ? (
        <p id={`${id}-issue`} className="field-error">
          Required for this answer.
        </p>
      ) : null}
    </div>
  );
}

export function StudioPreview({
  definition,
  page,
  workspace,
}: {
  readonly definition: FlowDefinition;
  readonly page: string;
  readonly workspace: StudioScenarios;
}) {
  const { scenarios, activeId, limit } = useSyncExternalStore(
    workspace.subscribe,
    workspace.getSnapshot,
  );
  const evaluated = scenarios.map((scenario) => ({
    ...scenario,
    result: previewStudioDefinition(definition, {
      answers: scenario.answers,
      context: scenario.context,
    }),
  }));
  const active = evaluated.find(({ id }) => id === activeId);
  const scenario = scenarios.find(({ id }) => id === activeId);
  if (!active?.result.ok || !scenario) {
    return (
      <section className="card studio-page" role="alert">
        <h2>Preview unavailable</h2>
        {active?.result.ok === false ? (
          <ul>
            {active.result.issues.map((issue, index) => (
              <li key={index}>
                {issue.code.replaceAll("_", " ")} · {issue.path.join(" / ") || "Form"}
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    );
  }

  const { answers, result } = active;
  const { progress, definition: publicDefinition } = result.value;
  const step = progress.steps.find(({ id }) => id === page);
  const authored = definition.steps.find(({ id }) => id === page);
  const trace = progress.branchTrace?.find(({ stepId }) => stepId === page);
  const decisions = step ? inspectStudioFieldDecisions(definition, step) : [];
  function change(path: FormAnswerPath, value: AnswerValue | undefined): void {
    workspace.setAnswer(path, value);
  }

  return (
    <div className="studio-preview-workspace">
      <section className="card studio-page" aria-label="Interactive preview">
        <div className="studio-section-heading">
          <h2>{authored ? stepTitle(authored) : "Preview"}</h2>
          <button className="secondary" type="button" onClick={() => workspace.reset()}>
            Reset answers
          </button>
        </div>
        <p className="studio-muted">Try sample answers. This preview creates no submission.</p>
        {step ? (
          projectFormStep({
            definition: publicDefinition,
            answers,
            step,
            calculations: progress.calculations,
            decimalCalculations: progress.decimalCalculations,
          }).map((node, index) => {
            if (node.type === "field")
              return (
                <PreviewField
                  key={node.field.id}
                  node={node}
                  issues={step.issues ?? []}
                  change={change}
                  editRepeat={(path, edit) => workspace.editRepeat(path, edit)}
                />
              );
            if (node.type === "heading") return null;
            return <p key={index}>{node.text}</p>;
          })
        ) : (
          <p>This page is outside the current route. Try a different answer on an earlier page.</p>
        )}
        {decisions.length ? (
          <section aria-label="Field decisions" className="studio-rule-settings">
            <h3>Field decisions</h3>
            <ul>
              {decisions.map((decision) => {
                let visibility = "Hidden";
                if (decision.visible) {
                  visibility = decision.required ? "Shown and required" : "Shown";
                }

                return (
                  <li key={controlId(decision.answerPath)}>
                    <strong>{decision.label}</strong> · {visibility}
                    {decision.visibleWhen && "equals" in decision.visibleWhen ? (
                      <>
                        {" "}
                        · Show when <code>{decision.visibleWhen.field}</code> equals{" "}
                        {String(decision.visibleWhen.equals)}
                      </>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
        <h3>Active route</h3>
        <ol className="studio-route">
          {progress.steps.map(({ id }) => {
            const entry = definition.steps.find((candidate) => candidate.id === id);
            return <li key={id}>{entry ? stepTitle(entry) : id}</li>;
          })}
        </ol>
        {trace?.results.length ? (
          <p className="studio-muted">Branch checks: {trace.results.join(", ")}</p>
        ) : null}
      </section>
      <aside className="card studio-side studio-scenario-panel" aria-label="Preview scenarios">
        <h2>Scenarios</h2>
        <p className="studio-muted">
          Keep separate answer sets and compare the route each one takes.
        </p>
        <div className="studio-toolbar">
          <button
            type="button"
            className="secondary"
            disabled={scenarios.length >= limit}
            onClick={() => workspace.add()}
          >
            New scenario
          </button>
          <button
            type="button"
            className="secondary"
            disabled={scenarios.length >= limit}
            onClick={() => workspace.add(true)}
          >
            Duplicate scenario
          </button>
        </div>
        {evaluated.map((scenario) => (
          <button
            key={scenario.id}
            type="button"
            className="studio-outline-row"
            aria-pressed={scenario.id === activeId}
            onClick={() => workspace.select(scenario.id)}
          >
            <strong>Scenario {scenario.id}</strong>
            {scenario.result.ok ? (
              <small className="studio-muted">
                {scenario.result.value.progress.steps
                  .map(({ id }) => {
                    const step = definition.steps.find((entry) => entry.id === id);
                    return step ? stepTitle(step) : id;
                  })
                  .join(" → ")}
              </small>
            ) : (
              <small className="studio-muted">Preview unavailable</small>
            )}
          </button>
        ))}
        <SampleContext
          fields={definition.context ?? []}
          values={scenario.context}
          update={(id, value) => {
            workspace.setContext(id, value);
          }}
        />
        <SampleCompletion definition={definition} scenario={scenario} />
      </aside>
    </div>
  );
}
