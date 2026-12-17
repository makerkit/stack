import type { Branch, Condition, FlowDefinition } from "@makerkit/forms";
import { inspectStudioRoutes } from "@makerkit/forms-client/authoring";
import { stepTitle } from "./fields.ts";

interface RoutesProps {
  readonly definition: FlowDefinition;
  readonly selected: string;
  select(this: void, stepId: string): void;
  preview(this: void, stepId: string): void;
}

function conditionLabel(condition: Condition): string {
  if ("equals" in condition) return `${condition.field} equals ${condition.equals}`;
  if ("conditions" in condition) {
    return condition.op === "all"
      ? `All ${condition.conditions.length} conditions match`
      : `Any of ${condition.conditions.length} conditions match`;
  }
  if (condition.op === "not") return "Condition does not match";
  if (condition.op === "compare_fields")
    return `Compare ${condition.left.field} with ${condition.right.field}`;
  if (condition.op === "present") return `${condition.field} has an answer`;
  if (condition.op === "includes") return `${condition.field} includes ${condition.value}`;
  if (condition.op === "in") return `${condition.field} matches a configured value`;
  return `${condition.field} matches a range condition`;
}

function destination(definition: FlowDefinition, target: Branch["to"]): string {
  if (target === null) return "Finish form";
  if (typeof target === "object") {
    return definition.outcomes?.find(({ id }) => id === target.outcome)?.label ?? target.outcome;
  }
  const step = definition.steps.find(({ id }) => id === target);
  return step ? stepTitle(step) : target;
}

export function StudioRoutes({ definition, selected, select, preview }: RoutesProps) {
  const pages = inspectStudioRoutes(definition);
  return (
    <section className="studio-route-board" aria-label="Form routes">
      <header className="studio-board-header">
        <div>
          <h2>Form routes</h2>
          <p className="studio-muted">
            Branches run in priority order on each page. The fallback runs when none match.
          </p>
        </div>
        <button type="button" className="secondary" onClick={() => preview(selected)}>
          Test selected route
        </button>
      </header>
      <ol className="studio-route-flow">
        {pages.map(({ step, routes, fallback }, index) => (
          <li key={step.id} className="studio-route-node">
            <button
              type="button"
              className="studio-route-page"
              aria-pressed={selected === step.id}
              onClick={() => select(step.id)}
            >
              <span className="studio-page-index" aria-hidden="true">
                {index + 1}
              </span>
              <span>
                <strong>{stepTitle(step)}</strong>
                <small>
                  {step.fields.length} fields · {routes.length} branches
                </small>
              </span>
            </button>
            <ul className="studio-route-edges">
              {routes.map(({ index, branch }) => (
                <li key={index}>
                  <span>{conditionLabel(branch.when)}</span>
                  <strong>{destination(definition, branch.to)}</strong>
                </li>
              ))}
              <li className="studio-route-fallback">
                <span>Otherwise</span>
                <strong>{destination(definition, fallback)}</strong>
              </li>
            </ul>
          </li>
        ))}
      </ol>
    </section>
  );
}
