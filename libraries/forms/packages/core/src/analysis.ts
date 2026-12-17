import { MAX_CONTEXT_FIELDS } from "./context.ts";
import type { CustomFields } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { FlowDefinition, Definition } from "./definition.ts";
import { collectDefinitionDependencies } from "./dependencies.ts";
import type { DefinitionDependency } from "./dependencies.ts";
import { isRecord, MAX_TEXT_LENGTH } from "./fields.ts";
import type { Issue } from "./fields.ts";
import {
  checkBodyLimit,
  createFormsLimits,
  DEFAULT_MAX_BODY_BYTES,
  FORMS_LIMITS,
} from "./limits.ts";
import type { FormsLimits } from "./limits.ts";

type Path = readonly string[];

export interface LimitViolation {
  readonly resource: keyof FormsLimits;
  readonly path: Path;
  readonly required: number;
  readonly limit: number;
}

export interface DefinitionMetrics {
  readonly steps: number;
  readonly fields: number;
  /** Includes repeat containers and children, counted once per definition. */
  readonly fieldDefinitions: number;
  readonly repeatDepth: number;
  readonly answerSlots: number;
  readonly formulaNodes: number;
  readonly conditionNodes: number;
  readonly fieldDependencyDepth: number;
  /** ASCII text capacity alone, excluding JSON overhead and non-text answers. */
  readonly textCapacityBytes: number;
}

export interface DefinitionWarning {
  readonly code:
    | "unreachable_step"
    | "unreachable_branch"
    | "unused_outcome"
    | "text_capacity_exceeds_body";
  readonly path: Path;
}

export interface DefinitionAnalysis {
  readonly valid: boolean;
  readonly issues: readonly Issue[];
  readonly violations: readonly LimitViolation[];
  readonly warnings: readonly DefinitionWarning[];
  /** A malformed definition may have a partial diagnosis but never partial metrics. */
  readonly metrics: DefinitionMetrics | null;
}

export interface DefinitionAnalysisOptions {
  readonly customFields?: CustomFields;
  readonly limits?: Partial<FormsLimits>;
  readonly maxBodyBytes?: number;
}

function fieldPath(path: Path): string | undefined {
  if (path[0] !== "steps" || path[2] !== "fields") return undefined;
  let end = 4;
  while (path[end] === "fields") end += 2;
  if (path[end] === "checks" || path[end] === "uniqueKeys") return undefined;
  return path.slice(0, end).join("/");
}

function dependencyDepth(dependencies: readonly DefinitionDependency[]): number {
  const references = new Map<string, Set<string>>();
  for (const edge of dependencies) {
    const source = fieldPath(edge.source);
    const target = fieldPath(edge.target);
    if (!source || !target) continue;
    const links = references.get(source) ?? new Set<string>();
    links.add(target);
    references.set(source, links);
  }

  // Validated fields reference earlier fields only.
  const depths = new Map<string, number>();
  function depth(field: string): number {
    const cached = depths.get(field);
    if (cached !== undefined) return cached;
    let count = 0;
    for (const target of references.get(field) ?? []) count = Math.max(count, 1 + depth(target));
    depths.set(field, count);
    return count;
  }
  let longest = 0;
  for (const field of references.keys()) longest = Math.max(longest, depth(field));
  return longest;
}

type ReportLimit = (resource: keyof FormsLimits, required: number, path: Path) => void;

function expressions(definition: Definition, report: ReportLimit) {
  let formulaNodes = 0;
  let conditionNodes = 0;

  function tree(root: unknown, path: Path, kind: "formula" | "condition") {
    let nodes = 0;
    let height = 0;
    function visit(node: unknown, depth: number) {
      if (!isRecord(node)) return;
      nodes++;
      height = Math.max(depth, height);
      if (kind === "condition") {
        visit(node.condition, depth + 1);
        if (Array.isArray(node.conditions)) {
          for (const child of node.conditions) visit(child, depth + 1);
        }
        return;
      }
      if (Array.isArray(node.values)) {
        for (const child of node.values) visit(child, depth + 1);
      }
      if (Array.isArray(node.cases)) {
        for (const branch of node.cases as unknown[]) {
          if (isRecord(branch)) visit(branch.value, depth + 1);
        }
      }
      for (const key of ["left", "right", "value", "otherwise"]) visit(node[key], depth + 1);
    }
    visit(root, 1);
    if (kind === "formula") {
      formulaNodes += nodes;
      report("formulaNodes", nodes, path);
      report("formulaDepth", height, path);
    } else {
      conditionNodes += nodes;
      report("conditionNodes", nodes, path);
      report("conditionDepth", height, path);
    }
  }

  // Only walk normalized format data. Custom JSON is opaque to the expression language.
  function scan(value: unknown, path: Path) {
    if (Array.isArray(value)) {
      value.forEach((child: unknown, index) => scan(child, [...path, String(index)]));
    } else if (isRecord(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (key === "config") continue;
        const location = [...path, key];
        if (key === "formula") tree(child, location, "formula");
        if (["visibleWhen", "requiredWhen", "assert", "when", "where"].includes(key)) {
          tree(child, location, "condition");
        }
        if (typeof child === "object") scan(child, location);
      }
    }
  }
  scan(definition, []);
  return { formulaNodes, conditionNodes };
}

function list(input: unknown): readonly unknown[] {
  return Array.isArray(input) ? input : [];
}

// A hard ceiling may stop the parser halfway through a repeat. Inspect only bounded
// structural keys on raw input so we can still identify the offending expansion.
function structure(input: unknown, report: ReportLimit) {
  let fields = 0;
  let fieldDefinitions = 0;
  let answerSlots = 0;
  let repeatDepth = 0;
  let textCapacityBytes = 0;
  let steps = 0;
  let lastSlot: Path = [];
  const maxDefinitions =
    FORMS_LIMITS.answerSlots * (FORMS_LIMITS.repeatDepth + 1) + FORMS_LIMITS.fields;

  function visit(entries: readonly unknown[], path: Path, depth: number, copies: number) {
    if (depth === 0) fields += entries.length;
    report("fields", depth === 0 ? fields : entries.length, path);
    for (let index = 0; index < Math.min(entries.length, FORMS_LIMITS.fields); index++) {
      if (fieldDefinitions >= maxDefinitions) return;
      const field = entries[index];
      if (!isRecord(field)) continue;
      fieldDefinitions++;
      const location = [...path, String(index)];
      if (field.type === "repeat") {
        repeatDepth = Math.max(repeatDepth, depth + 1);
        report("repeatDepth", depth + 1, location);
        const items = field.maxItems;
        if (typeof items !== "number" || !Number.isSafeInteger(items) || items < 1) continue;
        report("repeatItems", items, [...location, "maxItems"]);
        if (depth < FORMS_LIMITS.repeatDepth && items <= FORMS_LIMITS.repeatItems) {
          visit(list(field.fields), [...location, "fields"], depth + 1, copies * items);
        }
        continue;
      }
      // Derived row values occupy slots in the retained final snapshot.
      if (depth === 0 && (field.type === "calculated" || field.type === "calculated_decimal"))
        continue;
      if (field.type === "choice" || field.type === "multi_choice") {
        report("choiceOptions", list(field.options).length, [...location, "options"]);
      }
      if (field.type === "text") {
        const length = isRecord(field.constraints) ? field.constraints.maxLength : undefined;
        textCapacityBytes += copies * (typeof length === "number" ? length : MAX_TEXT_LENGTH);
      }
      answerSlots += copies;
      lastSlot = location;
    }
  }

  if (isRecord(input) && input.formatVersion === 2) {
    const context = list(input.context).slice(0, MAX_CONTEXT_FIELDS);
    for (const [index, field] of context.entries()) {
      if (isRecord(field) && (field.type === "choice" || field.type === "multi_choice")) {
        report("choiceOptions", list(field.options).length, ["context", String(index), "options"]);
      }
    }
    const entries = list(input.steps);
    steps = entries.length;
    report("steps", steps, ["steps"]);
    report("outcomes", list(input.outcomes).length, ["outcomes"]);
    for (const [index, step] of entries.slice(0, FORMS_LIMITS.steps).entries()) {
      if (!isRecord(step)) continue;
      const path = ["steps", String(index)];
      report("branchesPerStep", list(step.branches).length, [...path, "branches"]);
      visit(list(step.fields), [...path, "fields"], 0, 1);
    }
  } else if (isRecord(input)) {
    steps = 1;
    visit(list(input.fields), ["fields"], 0, 1);
  }
  report("answerSlots", answerSlots, lastSlot);
  return { fields, steps, fieldDefinitions, repeatDepth, answerSlots, textCapacityBytes };
}

// A condition and its negation can both be unresolved. Only presence is total,
// so preserve fallthrough for comparisons, including on optional answers.
function checkRoutes(definition: FlowDefinition, warnings: DefinitionWarning[]) {
  const reachable = new Set<string>();
  let fallsThrough = true;
  for (const [index, step] of definition.steps.entries()) {
    const path = ["steps", String(index)];
    if (!fallsThrough && !reachable.has(step.id)) {
      warnings.push({ code: "unreachable_step", path });
      continue;
    }
    fallsThrough = true;
    const seen = new Map<string, boolean>();
    for (const [position, branch] of (step.branches ?? []).entries()) {
      if (!fallsThrough) {
        warnings.push({
          code: "unreachable_branch",
          path: [...path, "branches", String(position)],
        });
        continue;
      }
      if (typeof branch.to === "string") reachable.add(branch.to);
      if (!("op" in branch.when)) continue;
      const negative = branch.when.op === "not";
      const rule = negative ? branch.when.condition : branch.when;
      if (!("op" in rule) || rule.op !== "present") continue;
      const key = (rule.source ?? "local") + "/" + rule.field;
      if (seen.get(key) === !negative) fallsThrough = false;
      seen.set(key, negative);
    }
  }
}

export function analyzeDefinition(
  input: unknown,
  options: DefinitionAnalysisOptions = {},
): DefinitionAnalysis {
  const limits = createFormsLimits(options.limits);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  checkBodyLimit(maxBodyBytes);
  const violations: LimitViolation[] = [];
  const warnings: DefinitionWarning[] = [];
  function report(resource: keyof FormsLimits, required: number, path: Path) {
    const limit = limits[resource];
    if (required > limit) violations.push({ resource, required, limit, path });
  }
  const parsed = validateDefinition(input, options.customFields);
  const counts = structure(parsed.ok ? parsed.value : input, report);
  if (!parsed.ok)
    return { valid: false, issues: parsed.issues, violations, warnings, metrics: null };

  const definition = parsed.value;
  const dependencies = collectDefinitionDependencies(definition);
  if (definition.formatVersion === 2) {
    checkRoutes(definition, warnings);
    const used = new Set(
      dependencies.filter((edge) => edge.target[0] === "outcomes").map((edge) => edge.target[1]),
    );
    for (const index of (definition.outcomes ?? []).keys()) {
      if (!used.has(String(index)))
        warnings.push({ code: "unused_outcome", path: ["outcomes", String(index)] });
    }
  }
  if (counts.textCapacityBytes > maxBodyBytes)
    warnings.push({ code: "text_capacity_exceeds_body", path: [] });
  const metrics = {
    ...counts,
    ...expressions(definition, report),
    fieldDependencyDepth: dependencyDepth(dependencies),
  };
  return { valid: violations.length === 0, issues: [], violations, warnings, metrics };
}
