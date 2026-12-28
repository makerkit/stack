import { StackError, createErrorGuard, validateId } from "@makerkit/stack-kit";

export type WorkflowsErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "CONFLICT"
  | "KEY_CONFLICT"
  | "INVALID_DEFINITION"
  | "UNSUPPORTED"
  | "LIMIT"
  | "RETRY"
  | "UNCERTAIN"
  | "PERMANENT"
  | "LEASE_LOST"
  | "UNAVAILABLE";
export class WorkflowsError extends StackError<WorkflowsErrorCode> {
  override readonly name = "WorkflowsError";
}
export const isWorkflowsError = createErrorGuard<WorkflowsError>("WorkflowsError");
export function fail(code: WorkflowsErrorCode, path = "workflow"): never {
  throw new WorkflowsError(code, "Workflow operation refused.", {
    details: { path, reason: code },
    retryable: code === "RETRY",
  });
}
export type Scalar = string | number | boolean | null;
export type Value = Scalar | Data | Value[];
export type Data = { [key: string]: Value };
export type Step = {
  id: string;
  type: string;
  version: number;
  name: string;
  config: Data;
  meta?: Data;
  final?: boolean;
};
export type Link = {
  id: string;
  source: string;
  target: string;
  input: string;
  output: string;
  label?: string;
  guard?: string;
  permission?: string;
  meta?: Data;
};
export type Workflow = {
  schema: 1;
  id: string;
  name: string;
  revision: string;
  description?: string;
  meta?: Data;
  nodes: Step[];
  edges: Link[];
} & ({ mode: "automation"; initial?: never } | { mode: "machine"; initial: string });
export type Field = {
  id: string;
  type: "number" | "text" | "email" | "date" | "boolean" | "url" | "record";
  required?: boolean;
  fallback?: Scalar;
};
export type Variable = { kind: "variable"; source: string; field: string };
export type Mapping = Record<string, { value: Scalar | Variable; transform?: string }>;
export type Transform = { id: string; type: Field["type"]; apply: (input: Scalar) => Scalar };
export type Port = { id: string; fallback?: boolean };
export type Issue = {
  code: string;
  severity: "error" | "warning";
  message: string;
  node?: string;
  edge?: string;
  field?: string;
  recovery?: string;
};
export type Spec = {
  type: string;
  version: number;
  kind:
    | "trigger"
    | "action"
    | "branch"
    | "condition"
    | "delay"
    | "approval"
    | "event"
    | "state"
    | "end"
    | "notification"
    | "human"
    | "integration";
  capability?: string;
  ports?: (config: Data) => { inputs: Port[]; outputs: Port[] };
  fields?: (config: Data) => Field[];
  destinations?: Field[];
  transforms?: Transform[];
  validate?: (step: Step, available: (source: string) => Field[]) => Issue[];
  migrate?: (old: Step) => Data;
  retry?: { limit: number; delayMs: number };
  timeoutMs?: number;
};
export function object(v: unknown): v is Data {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
export function validId(v: unknown): v is string {
  return (
    !validateId(v) &&
    typeof v === "string" &&
    !!v.trim() &&
    !Object.hasOwn(Object.prototype, v) &&
    v !== "prototype" &&
    v !== "$context"
  );
}
export function id(v: unknown): string {
  return validId(v) ? v : fail("INVALID_INPUT", "id");
}
export function bounded(n: unknown, max: number, min = 1): number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max
    ? n
    : fail("INVALID_INPUT", "limit");
}
// Reject accessors, lossy JSON encodings and polluted keys before invoking application code.
export function snapshot<T>(value: T, bytes = 524288): T {
  let budget = bytes;
  function visit(v: unknown, d: number): void {
    if (--budget < 0 || d > 48) fail("LIMIT");
    if (typeof v === "string") {
      budget -= v.length;
      if (!v.isWellFormed() || v.includes("\u0000")) fail("INVALID_INPUT");
      return;
    }
    if (v === null || typeof v === "boolean" || Number.isFinite(v)) return;
    if (typeof v !== "object" || !v) fail("INVALID_INPUT");
    const array = Array.isArray(v);
    const proto: unknown = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      fail("INVALID_INPUT");
    const keys = Reflect.ownKeys(v);
    if (keys.length > budget + 1) fail("LIMIT");
    if (array && keys.length !== v.length + 1) fail("INVALID_INPUT");
    for (const key of keys) {
      if (array && key === "length") continue;
      if (
        typeof key !== "string" ||
        ["__proto__", "prototype", "constructor"].includes(key) ||
        !key.isWellFormed() ||
        key.includes("\u0000") ||
        (array && (!/^\d+$/.test(key) || String(Number(key)) !== key || Number(key) >= v.length))
      )
        fail("INVALID_INPUT");
      budget -= key.length;
      const desc = Object.getOwnPropertyDescriptor(v, key);
      if (!desc?.enumerable || !("value" in desc)) fail("INVALID_INPUT");
      visit(desc.value, d + 1);
    }
  }
  visit(value, 0);
  const text = JSON.stringify(value);
  if (new TextEncoder().encode(text).length > bytes) fail("LIMIT");
  return JSON.parse(text) as T;
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (object(value))
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(value[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
export function parseWorkflow(
  raw: unknown,
  migrations: ReadonlyMap<number, (previous: Data) => Data> = new Map(),
): Workflow {
  let v: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > 1048576) fail("LIMIT");
    try {
      v = JSON.parse(raw);
    } catch {
      fail("INVALID_INPUT");
    }
  }
  v = snapshot(v, 1048576);
  // Only an explicitly registered legacy schema can be upgraded. Never guess at future formats.
  if (object(v) && v.schema === 0 && migrations.has(0))
    v = snapshot(migrations.get(0)!(v), 1048576);
  const meta = (x: Data) => x.meta === undefined || object(x.meta);
  if (
    !object(v) ||
    v.schema !== 1 ||
    !validId(v.id) ||
    typeof v.name !== "string" ||
    typeof v.revision !== "string" ||
    !meta(v) ||
    (v.description !== undefined && typeof v.description !== "string") ||
    !(v.mode === "automation"
      ? v.initial === undefined
      : v.mode === "machine" && typeof v.initial === "string") ||
    !Array.isArray(v.nodes) ||
    !Array.isArray(v.edges) ||
    v.nodes.length > 2000 ||
    v.edges.length > 6000 ||
    !v.nodes.every(
      (n) =>
        object(n) &&
        validId(n.id) &&
        validId(n.type) &&
        typeof n.name === "string" &&
        Number.isSafeInteger(n.version) &&
        Number(n.version) > 0 &&
        object(n.config) &&
        meta(n) &&
        (n.final === undefined || typeof n.final === "boolean"),
    ) ||
    !v.edges.every(
      (e) =>
        object(e) &&
        meta(e) &&
        [e.id, e.source, e.target, e.input, e.output].every(validId) &&
        [e.label, e.permission, e.guard].every((f) => f === undefined || typeof f === "string"),
    )
  )
    fail("INVALID_INPUT", "definition");
  return v as Workflow;
}
export function resolve(values: Record<string, Data>, ref: Variable): Value | undefined {
  let current: Value | undefined = Object.hasOwn(values, ref.source)
    ? values[ref.source]
    : undefined;
  if (object(current) && Object.hasOwn(current, ref.field)) return current[ref.field];
  for (const key of ref.field.split(".")) {
    if (!object(current) || !validId(key) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}
export function interpolate(tokens: (string | Variable)[], values: Record<string, Data>) {
  return tokens
    .map((token) => {
      if (typeof token === "string") return token;
      const v = resolve(values, token);
      if (v == null || typeof v === "object") fail("INVALID_INPUT", "token");
      return String(v);
    })
    .join("");
}
function fits(field: Field, v: unknown): v is Scalar {
  if (v === null) return !field.required;
  if (field.type === "number") return typeof v === "number" && Number.isFinite(v);
  if (field.type === "boolean") return typeof v === "boolean";
  if (typeof v !== "string" || (field.required && !v.trim())) return false;
  if (field.type === "date")
    return (
      /^\d{4}-\d\d-\d\d$/.test(v) &&
      Number.isFinite(Date.parse(v)) &&
      new Date(v).toISOString().startsWith(v)
    );
  if (field.type === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  return field.type !== "url" || /^https?:\/\//.test(v);
}
export function mapFields(
  fields: Field[],
  bindings: unknown,
  transforms: Transform[] = [],
  values?: Record<string, Data>,
  available?: (source: string) => Field[],
): Data {
  if (!object(bindings) || Object.keys(bindings).some((k) => !fields.some((f) => f.id === k)))
    fail("INVALID_INPUT", "mapping");
  const result: Data = {};
  for (const f of fields) {
    const b = bindings[id(f.id)];
    if (b !== undefined && (!object(b) || !("value" in b))) fail("INVALID_INPUT", "binding");
    let raw: Value | undefined = b?.value;
    const op =
      b?.transform === undefined
        ? undefined
        : (transforms.find((t) => t.id === b.transform && t.type === f.type) ??
          fail("INVALID_INPUT", "transform"));
    if (object(raw)) {
      if (
        raw.kind !== "variable" ||
        typeof raw.field !== "string" ||
        typeof raw.source !== "string"
      )
        fail("INVALID_INPUT", "variable");
      const ref = raw as Variable;
      if (available) {
        const source = available(ref.source).find((s) => s.id === ref.field);
        if (
          !source ||
          !(source.type === f.type || (f.type === "text" && ["email", "url"].includes(source.type)))
        )
          fail("INVALID_INPUT", "field");
      }
      if (!values) continue;
      raw = resolve(values, ref);
    }
    const value = raw ?? f.fallback ?? null;
    if (!fits(f, value)) fail("INVALID_INPUT", "mapping");
    const output = op && value !== null ? op.apply(value) : value;
    if (!fits(f, output)) fail("INVALID_INPUT", "transform");
    result[f.id] = output;
  }
  return result;
}
export function signature(type: string, version: number) {
  return JSON.stringify([id(type), bounded(version, 2147483647)]);
}
export function migrateWorkflow(w: Workflow, specs: readonly Spec[]): Workflow {
  const next = parseWorkflow(w);
  for (const step of next.nodes) {
    const candidates = specs
      .filter((s) => s.type === step.type && s.version > step.version)
      .sort((a, b) => a.version - b.version);
    for (const spec of candidates) {
      if (!spec.migrate) break;
      step.config = spec.migrate(snapshot(step));
      step.version = spec.version;
    }
  }
  return parseWorkflow(next);
}
export function indexWorkflow(w: Workflow) {
  const nodes = new Map(w.nodes.map((n) => [n.id, n]));
  const outgoing = new Map<string, Link[]>(),
    incoming = new Map<string, Link[]>();
  for (const e of w.edges) {
    for (const [key, map] of [
      [e.source, outgoing],
      [e.target, incoming],
    ] as const) {
      const list = map.get(key) ?? [];
      list.push(e);
      map.set(key, list);
    }
  }
  return { nodes, outgoing, incoming };
}
export function validateWorkflow(
  input: unknown,
  specs: readonly Spec[],
  options: { maxSteps?: number; context?: Field[] } = {},
): Issue[] {
  const issues: Issue[] = [];
  function issue(code: string, message: string, node?: string, edge?: string, field?: string) {
    issues.push({
      code,
      message,
      severity: "error",
      ...(node ? { node } : {}),
      ...(edge ? { edge } : {}),
      ...(field ? { field } : {}),
      recovery: "Review this definition before publishing.",
    });
  }
  let w: Workflow;
  try {
    w = parseWorkflow(input);
  } catch {
    issue("schema", "Invalid or unsupported workflow");
    return issues;
  }
  const { nodes, outgoing, incoming } = indexWorkflow(w);
  const machine = w.mode === "machine";
  if (!w.name.trim() || !w.nodes.length) issue("empty", "Supply a name and steps");
  if (nodes.size > (options.maxSteps ?? 250)) issue("limit", "Reduce step count");
  const seen = new Set<string>(),
    catalog = new Map(specs.map((s) => [signature(s.type, s.version), s]));
  const ports = new Map<string, { inputs: Port[]; outputs: Port[] }>();
  const triggers: string[] = [];
  for (const n of w.nodes) {
    if (seen.has(n.id)) issue("duplicate", "Duplicate identity", n.id);
    seen.add(n.id);
    const s = catalog.get(JSON.stringify([n.type, n.version]));
    if (!s) {
      issue("registration", "Install this step version", n.id);
      continue;
    }
    if ((s.kind === "state") !== machine) issue("mode", "Step does not belong to this model", n.id);
    if (s.kind === "trigger") triggers.push(n.id);
    const links = incoming.get(n.id) ?? [],
      exits = outgoing.get(n.id) ?? [];
    if (!machine && links.length !== (s.kind === "trigger" ? 0 : 1))
      issue("incoming", "Expected one execution path per non-trigger step", n.id);
    if (machine && new Set(exits.map((e) => e.target)).size !== exits.length)
      issue("duplicate", "Remove duplicate transitions", n.id);
    if (s.kind === "trigger" && !exits.length)
      issue("trigger", "Connect the trigger to a step", n.id);
    if (s.kind === "end" && exits.length) issue("terminal", "Terminal steps cannot continue", n.id);
    try {
      if (s.retry) {
        bounded(s.retry.limit, 10, 0);
        bounded(s.retry.delayMs, 86400000);
      }
      if (s.timeoutMs !== undefined) bounded(s.timeoutMs, 3600000);
      const p = s.ports?.(n.config) ?? {
        inputs: s.kind === "trigger" ? [] : [{ id: "in" }],
        outputs: s.kind === "end" ? [] : [{ id: "out" }],
      };
      for (const group of [p.inputs, p.outputs])
        if (new Set(group.map((x) => id(x.id))).size !== group.length) fail("INVALID_INPUT");
      ports.set(n.id, p);
      if (!machine) {
        const used = new Set(exits.map((e) => e.output));
        if (used.size !== exits.length)
          issue("fanout", "Each outcome may have one destination", n.id);
        if (p.outputs.length > 1 || ["branch", "condition", "approval"].includes(s.kind)) {
          if (
            p.outputs.length < 2 ||
            !p.outputs.at(-1)?.fallback ||
            p.outputs.filter((o) => o.fallback).length !== 1
          )
            issue("fallback", "Declare one fallback outcome", n.id);
          if (p.outputs.some((o) => !used.has(o.id)))
            issue("outcome", "Connect all outcomes", n.id);
        }
      }
      const available = (source: string) => {
        if (source === "$context") return options.context ?? [];
        let current = n.id;
        for (let i = 0; i < nodes.size; i++) {
          const parents = incoming.get(current);
          if (parents?.length !== 1 || machine) return [];
          current = parents[0]!.source;
          if (current === source) {
            const step = nodes.get(source);
            if (step)
              return catalog.get(signature(step.type, step.version))?.fields?.(step.config) ?? [];
          }
        }
        return [];
      };
      function references(v: Value): void {
        if (Array.isArray(v)) v.forEach(references);
        else if (object(v)) {
          if (
            v.kind === "variable" &&
            (typeof v.source !== "string" || !available(v.source).some((f) => f.id === v.field))
          )
            fail("INVALID_INPUT", "variable");
          Object.values(v).forEach(references);
        }
      }
      references(n.config);
      if (s.destinations)
        mapFields(s.destinations, n.config.mapping, s.transforms, undefined, available);
      for (const item of s.validate?.(n, available) ?? []) issues.push({ ...item, node: n.id });
    } catch {
      issue(
        "configuration",
        "Check fields, variables and execution policy",
        n.id,
        undefined,
        "config",
      );
    }
  }
  for (const e of w.edges) {
    if (seen.has(e.id)) issue("duplicate", "Duplicate identity", undefined, e.id);
    seen.add(e.id);
    if (!nodes.has(e.source) || !nodes.has(e.target))
      issue("endpoint", "Connect existing steps", undefined, e.id);
    if (
      !ports.get(e.source)?.outputs.some((p) => p.id === e.output) ||
      !ports.get(e.target)?.inputs.some((p) => p.id === e.input)
    )
      issue("port", "Choose available ports", undefined, e.id);
    if (
      machine &&
      (!validId(e.permission) ||
        e.source === e.target ||
        (e.guard !== undefined && !validId(e.guard)))
    )
      issue("transition", "Specify a permitted state change", undefined, e.id);
  }
  if (machine && !w.edges.length) issue("transition", "Declare at least one transition");
  const initial = machine ? w.initial : triggers[0];
  if (!initial || !nodes.has(initial) || (!machine && triggers.length !== 1))
    issue("start", "Choose one initial step");
  const visited = new Set<string>(),
    queue = initial ? [initial] : [];
  for (const key of queue) {
    if (visited.has(key)) {
      if (!machine) issue("cycle", "Remove cycles or joins", key);
      continue;
    }
    visited.add(key);
    for (const e of outgoing.get(key) ?? []) queue.push(e.target);
  }
  for (const key of nodes.keys())
    if (!visited.has(key)) issue("unreachable", "No path from the start", key);
  return issues;
}
export function transition(
  w: Workflow,
  from: string,
  edge: string,
  permit: (permission: string, guard?: string) => boolean,
) {
  const e = w.edges.find((l) => l.id === edge && l.source === from);
  if (
    w.mode !== "machine" ||
    !e?.permission ||
    !w.nodes.some((n) => n.id === from) ||
    !w.nodes.some((n) => n.id === e.target) ||
    permit(e.permission, e.guard) !== true
  )
    fail("NOT_FOUND");
  return e.target;
}
export function firstMatch<T>(
  routes: readonly { port: string; when: T }[],
  matches: (condition: T) => boolean,
  fallback: string,
) {
  for (const route of routes) {
    const matched = matches(route.when);
    if (typeof matched !== "boolean") fail("INVALID_INPUT", "matches");
    if (matched) return route.port;
  }
  return fallback;
}
