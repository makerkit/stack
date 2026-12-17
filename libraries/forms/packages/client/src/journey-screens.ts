import { inspectDefinitionDependencies } from "@makerkit/forms-core";
import type {
  Answers,
  Definition,
  DefinitionDependency,
  Issue,
  LayoutNode,
  Progress,
  Step,
} from "@makerkit/forms-core";
import { FormsError } from "@makerkit/forms/errors";
import { projectFormStep } from "./project-step.ts";
import type { FormRenderField, FormRenderNode } from "./project-step.ts";

export interface FormScreenOptions {
  /** Consecutive fields in display order. A group's first authored field ID identifies the screen. */
  readonly groups?: readonly (readonly string[])[];
  /** Use the same seed for every render and reload of one attempt. */
  readonly randomize?: {
    readonly seed: string;
    readonly steps?: readonly string[];
    readonly choices?: readonly string[];
  };
}

export interface FormScreen {
  readonly id: string;
  readonly stepId: string;
  readonly fieldIds: readonly string[];
  readonly nodes: readonly FormRenderNode[];
  readonly issues: readonly Issue[];
  readonly lastInStep: boolean;
}

interface ScreenPlan {
  readonly id: string;
  readonly layout: LayoutNode[];
  readonly after: Set<string>;
}

function invalid(message: string): never {
  throw new FormsError("INVALID_REQUEST", message);
}

// Fixed non-cryptographic ordering. Filtering out a hidden choice preserves
// the order of the remaining choices, including after a reload.
function priority(seed: string, key: string) {
  let hash = 2166136261;
  for (const char of seed + "\0" + key) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b);
  return (hash ^ (hash >>> 16)) >>> 0;
}

function shuffled<T extends { readonly id: string }>(items: readonly T[], seed: string): T[] {
  const ranked = items.map((item) => ({ item, rank: priority(seed, item.id) }));
  return ranked.sort((a, b) => a.rank - b.rank).map((entry) => entry.item);
}

function orderScreens(screens: ScreenPlan[], seed: string) {
  const remaining = shuffled(screens, seed);
  const ordered: ScreenPlan[] = [];
  const seen = new Set<string>();
  while (remaining.length) {
    const index = remaining.findIndex((screen) =>
      Array.from(screen.after).every((id) => seen.has(id)),
    );
    if (index < 0) invalid("These screen groups have circular dependencies.");
    const screen = remaining.splice(index, 1)[0]!;
    ordered.push(screen);
    seen.add(screen.id);
  }
  return ordered;
}

function planStep(step: Step, groups: Map<string, readonly string[]>, choices: Set<string>) {
  const layout =
    step.layout ?? step.fields.map((field): LayoutNode => ({ type: "field", field: field.id }));
  const screens: ScreenPlan[] = [];
  const pending: LayoutNode[] = [];
  let group: readonly string[] = [];
  let position = 0;
  for (const node of layout) {
    pending.push(node);
    if (node.type !== "field") continue;
    if (position === group.length) {
      group = groups.get(node.field) ?? [node.field];
      position = 0;
      screens.push({ id: node.field, layout: [], after: new Set() });
    }
    if (node.field !== group[position++]) invalid("Group fields must be consecutive in one step.");
    groups.delete(node.field);
    screens.at(-1)!.layout.push(...pending);
    pending.length = 0;
  }
  if (position !== group.length) invalid("Screen groups cannot span steps.");
  if (!screens.length) screens.push({ id: "step:" + step.id, layout: [], after: new Set() });
  screens.at(-1)!.layout.push(...pending);
  for (const field of step.fields) {
    if (field.type === "choice" || field.type === "multi_choice") choices.delete(field.id);
  }
  return screens;
}

function linkDependencies(
  screens: ScreenPlan[],
  step: Step,
  index: number,
  dependencies: readonly DefinitionDependency[],
) {
  const owner = new Map<string, ScreenPlan>();
  for (const screen of screens) {
    for (const node of screen.layout) if (node.type === "field") owner.set(node.field, screen);
  }
  // Only field-to-field edges constrain display order. Branches and checks
  // are evaluated against the original step when leaving its last screen.
  const screenAt = (path: readonly string[]) => {
    if (path[0] !== "steps" || path[1] !== String(index) || path[2] !== "fields") return;
    const field = step.fields[Number(path[3])];
    return field && owner.get(field.id);
  };
  for (const edge of dependencies) {
    const source = screenAt(edge.source);
    const target = screenAt(edge.target);
    if (source && target && source !== target) source.after.add(target.id);
  }
}

export function planScreens(definition: Definition, options: FormScreenOptions) {
  const inspected = inspectDefinitionDependencies(definition);
  if (!inspected.ok)
    throw new FormsError("INVALID_DEFINITION", "Invalid journey definition.", inspected.issues);
  const steps: readonly Step[] =
    definition.formatVersion === 1 ? [{ id: "form", fields: definition.fields }] : definition.steps;
  if (options.groups !== undefined && !Array.isArray(options.groups))
    invalid("Supply a list of screen groups.");
  const groups = new Map<string, readonly string[]>();
  for (const group of options.groups ?? []) {
    if (!Array.isArray(group) || group.length < 2) invalid("Group at least two fields.");
    for (const id of group) {
      if (groups.has(id)) invalid("A field belongs to only one screen.");
      groups.set(id, group);
    }
  }
  const random = options.randomize;
  if (random && (typeof random.seed !== "string" || !random.seed || random.seed.length > 256))
    invalid("Supply a stable journey seed.");
  if (random?.steps !== undefined && !Array.isArray(random.steps)) invalid("Supply step IDs.");
  if (random?.choices !== undefined && !Array.isArray(random.choices))
    invalid("Supply choice IDs.");

  const randomSteps = new Set(random?.steps);
  const randomChoices = new Set(random?.choices);
  const unknownChoices = new Set(randomChoices);
  const plans = new Map<string, ScreenPlan[]>();
  for (const [index, step] of steps.entries()) {
    const screens = planStep(step, groups, unknownChoices);
    if (random && randomSteps.delete(step.id)) {
      linkDependencies(screens, step, index, inspected.value);
      plans.set(step.id, orderScreens(screens, random.seed + "." + step.id));
    } else plans.set(step.id, screens);
  }
  if (groups.size || randomSteps.size || unknownChoices.size)
    invalid("Unknown journey step, field or choice.");
  return { plans, randomChoices, seed: random?.seed };
}

export function projectScreens(
  definition: Definition,
  plan: ReturnType<typeof planScreens>,
  answers: Answers,
  progress: Progress,
): FormScreen[] {
  const screens: FormScreen[] = [];
  for (const step of progress.steps) {
    const fields = new Map<string, FormRenderField>();
    for (const node of projectFormStep({
      definition,
      step,
      answers,
      calculations: progress.calculations,
      decimalCalculations: progress.decimalCalculations,
    })) {
      if (node.type !== "field") continue;
      const id = node.field.id;
      if (node.options && plan.seed && plan.randomChoices.has(id)) {
        fields.set(id, { ...node, options: shuffled(node.options, plan.seed + "." + id) });
      } else fields.set(id, node);
    }
    const stepIssues =
      step.issues ??
      (progress.issues ?? []).filter(
        (issue) =>
          step.fieldIds.includes(issue.path[0] ?? "") ||
          (issue.path[0] === "steps" && issue.path[1] === step.id),
      );
    const start = screens.length;
    for (const screen of plan.plans.get(step.id) ?? []) {
      const nodes: FormRenderNode[] = [];
      const fieldIds: string[] = [];
      for (const node of screen.layout) {
        if (node.type !== "field") {
          nodes.push(node);
          continue;
        }
        const field = fields.get(node.field);
        if (field) {
          fieldIds.push(node.field);
          nodes.push(field);
        }
      }
      if (!fieldIds.length && !screen.id.startsWith("step:")) continue;
      const issues = stepIssues.filter(
        (issue) =>
          (issue.code !== "check_failed" || issue.path.length > 1) &&
          fieldIds.includes(issue.path[0] ?? ""),
      );
      screens.push({ id: screen.id, stepId: step.id, nodes, fieldIds, issues, lastInStep: false });
    }
    // A hidden-only step with a failing check must still block advancement.
    if (screens.length === start) {
      if (step.complete) continue;
      screens.push({
        id: "step:" + step.id,
        stepId: step.id,
        nodes: [],
        fieldIds: [],
        issues: [],
        lastInStep: false,
      });
    }
    const last = screens.at(-1)!;
    const assigned = new Set(screens.slice(start).flatMap((screen) => screen.issues));
    const remaining = stepIssues.filter((issue) => !assigned.has(issue));
    if (!step.complete && !remaining.length && !assigned.size)
      remaining.push({ code: "invalid", path: ["steps", step.id] });
    screens[screens.length - 1] = {
      ...last,
      lastInStep: true,
      issues: [...last.issues, ...remaining],
    };
  }
  return screens;
}
