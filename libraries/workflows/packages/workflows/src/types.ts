import type { Data, Step, Workflow, Spec, Issue } from "@makerkit/workflows-core";
import type { Clock } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { WorkflowsStore } from "./store.ts";

export type Actor = { tenantId: string; actorId: string };
export type Access = {
  actor: Actor;
  operation:
    | "save"
    | "publish"
    | "read"
    | "list"
    | "start"
    | "configure"
    | "signal"
    | "cancel"
    | "dispatch"
    | "execute"
    | "retry";
  workflowId?: string;
  step?: Step;
  runId?: string;
  tx?: SqlExecutor;
  subject?: string;
  revision?: string;
  port?: string;
  capability?: string;
};
export type Wait =
  | { kind: "timer"; until: string; relative?: boolean }
  | {
      kind: "approval" | "event";
      subject: string;
      revision: string;
      until: string;
      timeoutPort?: string;
    };
export type Result<O extends Data = Data> = { output?: O; port?: string; wait?: Wait };
export type Invocation<C> = {
  context: C;
  actor: Actor;
  runId: string;
  workflowId: string;
  step: Step;
  input: Data;
  config: Data;
  values: Record<string, Data>;
  metadata: Data;
  depth: number;
  executionKey: string;
  attempt: number;
  now: string;
  startedAt: string;
  eventTime: string;
  tx?: SqlExecutor;
  signal: AbortSignal;
};
export type Action<C> = Spec & {
  execute: (request: Invocation<C>) => Promise<Result> | Result;
  simulate?: (request: Invocation<C>) => Promise<Result> | Result;
  transactional?: boolean; // local database actions only
  replaySafe?: boolean;
  parseInput?: (input: Data) => Data;
  matches?: (input: Data, config: Data, sourceId: string) => boolean;
};
type Parser<T> = (input: Data) => T;
export function defineAction<
  C = undefined,
  I extends Data = Data,
  O extends Data = Data,
  K extends Data = Data,
>(
  options: Spec &
    Pick<Action<C>, "transactional" | "replaySafe" | "matches"> & {
      input?: Parser<I>;
      config?: Parser<K>;
      output?: Parser<O>;
      execute: (
        arg: Omit<Invocation<C>, "input" | "config"> & { input: I; config: K },
      ) => Result<O> | Promise<Result<O>>;
      simulate?: (
        arg: Omit<Invocation<C>, "input" | "config"> & { input: I; config: K },
      ) => Result<O> | Promise<Result<O>>;
    },
): Action<C> {
  const { input, output, config, execute, simulate, validate, ...spec } = options;
  function wrap(fn: typeof execute) {
    return async (req: Invocation<C>) => {
      const result = await fn({
        ...req,
        input: input && spec.kind !== "trigger" ? input(req.input) : (req.input as I),
        config: config ? config(req.config) : (req.config as K),
      });
      return output ? { ...result, output: output(result.output ?? {}) } : result;
    };
  }
  return {
    ...spec,
    ...(input ? { parseInput: input } : {}),
    validate(step, available) {
      config?.(step.config);
      return validate?.(step, available) ?? [];
    },
    execute: wrap(execute),
    ...(simulate ? { simulate: wrap(simulate) } : {}),
  };
}
export type Draft = { definition: Workflow; layout?: Data };
export type Flow = {
  draft: Draft;
  revision: string;
  active: string | null;
  enabled: boolean;
  archived: boolean;
};
export type Version = Draft & { publishedAt: string; actorId: string; protocol: 1 };
export type Status =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "uncertain";
export type Attempt = {
  input?: string;
  output?: string;
  node: string;
  attempt: number;
  status: "completed" | "waiting" | "failed" | "cancelled" | "uncertain";
  time: string;
  duration: number;
  via?: string;
  error?: string;
  nextAt?: string;
  reason?: string;
};
export type Run = {
  id: string;
  workflowId: string;
  revision: string;
  protocol: 1;
  status: Status;
  node: string;
  startedAt: string;
  eventTime: string;
  triggerKey: string;
  depth: number;
  completedAt?: string;
  wait?: Wait | { kind: "retry"; until: string };
  error?: string;
  attempt: number;
  instanceId: string;
  provider: string;
  generation: number;
};
export type State = Run & {
  input: Data;
  values: Record<string, Data>;
  unlaunched?: boolean;
  reservationGeneration?: number;
  lease?: { token: string; until: number };
  sequence: number;
};
export type Signal = {
  runId: string;
  node: string;
  subject: string;
  revision: string;
  port: string;
  data?: Data;
};
export type Trigger = {
  key: string;
  type: string;
  version: number;
  sourceId: string;
  eventTime: string;
  input: Data;
  depth?: number;
};
export type Start = { workflowId: string; key: string; input: Data };
export type Page = { cursor?: string | null; limit?: number };
export type Options<C> = {
  store: WorkflowsStore;
  registry: readonly Action<C>[];
  context: C;
  clock?: Clock;
  id?: () => string;
  actorId: string;
  authorize: (access: Access) => boolean | Promise<boolean>;
  provider?: string;
  limits?: {
    steps?: number;
    delayMs?: number;
    retries?: number;
    workflows?: number;
    enabled?: number;
    concurrent?: number;
    matches?: number;
  };
  validate?: (definition: Workflow) => Issue[];
  variables?: (actor: Actor, tx?: SqlExecutor) => Data;
  contextFields?: import("@makerkit/workflows-core").Field[];
  summarize?: (event: { node: string; status: Attempt["status"]; input: Data; output: Data }) => {
    input?: string;
    output?: string;
  };
  observe?: (event: {
    actor: Actor;
    runId: string;
    workflowId: string;
    attemptId: string;
    entry: Attempt;
    tx?: SqlExecutor;
  }) => Promise<void>;
  quota?: (arg: {
    /** Reservation generation. Provider replacement preserves this value until settlement. */
    generation: number;
    actor: Actor;
    workflowId: string;
    runId: string;
    operation: "reserve" | "settle";
    status: Status;
    tx?: SqlExecutor;
  }) => Promise<void>;
};
export type Dispatch = {
  kind: "create" | "wake" | "cancel";
  runId: string;
  tenantId: string;
  instanceId: string;
  generation: number;
  event?: string;
};
export type Work = Dispatch & {
  id: string;
  provider: string;
  status: "pending" | "delivered" | "exhausted";
  attempts: number;
  due: number;
  token?: string;
};
export interface Provider {
  name: string;
  send(command: Dispatch): Promise<void>;
  status?(instanceId: string): Promise<string>;
}
export type Progress = {
  status: Status;
  sequence: number;
  event?: string;
  sleep?: number;
  until?: number;
  retry?: boolean;
  relative?: boolean;
};
