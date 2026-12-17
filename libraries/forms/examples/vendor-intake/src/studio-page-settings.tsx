import { useState } from "react";
import type { FormEvent } from "react";
import type { Branch, Condition, FlowDefinition, LayoutNode, Step } from "@makerkit/forms";
import {
  listStudioConditionSources,
  listStudioRuleOperands,
  studioLayoutOf,
} from "@makerkit/forms-client/authoring";
import type { StudioCommand } from "@makerkit/forms-client/authoring";
import { stepTitle } from "./fields.ts";
import { StudioRuleBuilder } from "./studio-rule-builder.tsx";

interface SettingsProps {
  readonly definition: FlowDefinition;
  readonly step: Step;
  apply(this: void, commands: readonly StudioCommand[]): boolean;
  pending(this: void, value: boolean): void;
}

function LayoutSettings({
  step,
  apply,
  pending,
  locked,
}: Pick<SettingsProps, "step" | "apply" | "pending"> & { readonly locked: boolean }) {
  const [title, setTitle] = useState(stepTitle(step));
  const paragraph = studioLayoutOf(step).find((node) => node.type === "paragraph");
  const [description, setDescription] = useState(
    paragraph?.type === "paragraph" ? paragraph.text : "",
  );

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const layout = [...studioLayoutOf(step)];
    function setText(type: "heading" | "paragraph", raw: string) {
      const index = layout.findIndex((node) => node.type === type);
      const text = raw.trim();
      if (!text) {
        if (index >= 0) layout.splice(index, 1);
        return;
      }
      const node: LayoutNode = { type, text };
      if (index >= 0) layout[index] = node;
      else layout.splice(type === "heading" ? 0 : 1, 0, node);
    }

    setText("heading", title);
    setText("paragraph", description);
    if (apply([{ type: "layout.replace", stepId: step.id, layout }])) pending(false);
  }

  return (
    <form onSubmit={save} onChange={() => pending(true)}>
      <label>
        Page title
        <input
          required
          maxLength={120}
          value={title}
          disabled={locked}
          onChange={(event) => setTitle(event.currentTarget.value)}
        />
      </label>
      <label>
        Page description
        <textarea
          maxLength={2000}
          value={description}
          disabled={locked}
          onChange={(event) => setDescription(event.currentTarget.value)}
        />
      </label>
      <button type="submit" className="secondary" disabled={locked}>
        Apply page settings
      </button>
    </form>
  );
}

function BranchSettings({
  definition,
  step,
  apply,
  pending,
  locked,
}: SettingsProps & { readonly locked: boolean }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState("");
  const [match, setMatch] = useState("");
  const [target, setTarget] = useState("");
  const [building, setBuilding] = useState(false);
  const [guided, setGuided] = useState<Condition | null>(null);
  const operands = listStudioRuleOperands(definition, { stepId: step.id });
  const sources = listStudioConditionSources(definition, { stepId: step.id });
  const sourceOptions = sources.find((entry) => entry.field === source)?.options ?? [];
  const following = definition.steps.slice(
    definition.steps.findIndex(({ id }) => id === step.id) + 1,
  );
  const branches = step.branches ?? [];

  function destination(branch: Branch): string {
    if (branch.to === null) return "Finish form";
    if (typeof branch.to === "object") {
      const outcome = branch.to.outcome;
      return definition.outcomes?.find(({ id }) => id === outcome)?.label ?? "Finish form";
    }
    const page = definition.steps.find(({ id }) => id === branch.to);
    return page ? stepTitle(page) : branch.to;
  }

  function ruleLabel(branch: Branch): string {
    const condition = branch.when;
    if (!("equals" in condition)) return "Advanced condition";
    const entry = sources.find(({ field }) => field === condition.field);
    const label = entry?.options.find(({ value }) => value === condition.equals)?.label;
    return `${entry?.label ?? condition.field} is ${label ?? String(condition.equals)}`;
  }

  function setBranches(next: readonly Branch[]): boolean {
    return apply([{ type: "step.branches", stepId: step.id, branches: next }]);
  }

  function moveUp(index: number) {
    const next = [...branches];
    const rule = next.splice(index, 1)[0];
    if (!rule) return;
    next.splice(index - 1, 0, rule);
    setBranches(next);
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const option = sourceOptions.find(({ value }) => JSON.stringify(value) === match);
    const when = guided ?? (option ? { field: source, equals: option.value } : null);
    if (!when) return;

    const outcome = target.startsWith("outcome:") ? target.slice("outcome:".length) : "";
    const branch = { when, to: outcome ? { outcome } : target || null };
    if (setBranches([...branches, branch])) {
      setOpen(false);
      pending(false);
    }
  }

  return (
    <section className="studio-rule-settings" aria-label="Page branching">
      <h3>Branching</h3>
      <p className="studio-muted">
        The first matching rule wins. Otherwise, continue in page order.
      </p>
      <ol className="studio-rule-list">
        {branches.map((branch, index) => (
          <li key={index} tabIndex={-1} data-studio-property="branches" data-studio-index={index}>
            <p>
              {ruleLabel(branch)} → {destination(branch)}
            </p>
            <div className="studio-toolbar">
              {index > 0 ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={locked || open}
                  onClick={() => moveUp(index)}
                >
                  Move rule up
                </button>
              ) : null}
              <button
                type="button"
                className="secondary"
                disabled={locked || open}
                onClick={() => setBranches(branches.filter((_, row) => row !== index))}
              >
                Remove rule
              </button>
            </div>
          </li>
        ))}
      </ol>
      {open ? (
        <form onSubmit={add} onChange={() => pending(true)}>
          {building ? (
            <StudioRuleBuilder
              operands={operands}
              save={(condition) => {
                setGuided(condition);
                setBuilding(false);
                pending(true);
              }}
              cancel={() => setBuilding(false)}
            />
          ) : null}
          {!building && guided ? (
            <div className="studio-toolbar">
              <p className="studio-muted">Guided condition ready to apply.</p>
              <button
                type="button"
                className="secondary"
                disabled={locked}
                onClick={() => setGuided(null)}
              >
                Use simple condition
              </button>
            </div>
          ) : null}
          {!building && !guided ? (
            <>
              {" "}
              <label>
                When field
                <select
                  required
                  value={source}
                  disabled={locked}
                  onChange={(event) => {
                    setSource(event.currentTarget.value);
                    setMatch("");
                  }}
                >
                  <option value="">Choose a field</option>
                  {sources.map((entry) => (
                    <option key={entry.field} value={entry.field}>
                      {entry.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Equals
                <select
                  required
                  value={match}
                  onChange={(event) => setMatch(event.currentTarget.value)}
                >
                  <option value="">Choose an answer</option>
                  {sourceOptions.map(({ value, label }) => (
                    <option key={JSON.stringify(value)} value={JSON.stringify(value)}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {operands.length ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={locked}
                  onClick={() => setBuilding(true)}
                >
                  Build compound condition
                </button>
              ) : null}
            </>
          ) : null}
          <label>
            Go to
            <select value={target} onChange={(event) => setTarget(event.currentTarget.value)}>
              <option value="">Finish form</option>
              {(definition.outcomes ?? []).map((outcome) => (
                <option key={outcome.id} value={`outcome:${outcome.id}`}>
                  {outcome.label}
                </option>
              ))}
              {following.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {stepTitle(entry)}
                </option>
              ))}
            </select>
          </label>
          <div className="studio-toolbar">
            <button type="submit" disabled={locked || building}>
              Apply branch
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setOpen(false);
                setBuilding(false);
                setGuided(null);
                pending(false);
              }}
            >
              Cancel branch
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="secondary"
          disabled={locked || (!sources.length && !operands.length)}
          data-studio-property="branches"
          onClick={() => setOpen(true)}
        >
          Add branch
        </button>
      )}
    </section>
  );
}

export function StudioPageSettings(props: SettingsProps) {
  const [staged, setStaged] = useState<"layout" | "branches" | null>(null);
  function stage(section: "layout" | "branches", value: boolean): void {
    if (!value && staged !== section) return;
    setStaged(value ? section : null);
    props.pending(value);
  }

  return (
    <>
      <h2>Page settings</h2>
      <LayoutSettings
        step={props.step}
        apply={props.apply}
        pending={(value) => stage("layout", value)}
        locked={staged === "branches"}
      />
      <BranchSettings
        {...props}
        pending={(value) => stage("branches", value)}
        locked={staged === "layout"}
      />
    </>
  );
}
