import { systemClock, encodeCursor, decodeCursor } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import {
  id,
  signature,
  snapshot,
  canonical,
  parseWorkflow,
  validateWorkflow,
  indexWorkflow,
  fail,
  WorkflowsError,
  bounded,
  isWorkflowsError,
  mapFields,
  object,
} from "@makerkit/workflows-core";
import type { Workflow, Step, Data } from "@makerkit/workflows-core";
import type {
  Access,
  Action,
  Options,
  Draft,
  Flow,
  Version,
  State,
  Run,
  Page,
  Signal,
  Trigger,
  Start,
  Status,
  Attempt,
  Provider,
  Work,
  Result,
  Progress,
  Invocation,
  Dispatch,
} from "./types.ts";
import type { Query, Session, Bucket } from "./store.ts";
export * from "./types.ts";
export * from "./store.ts";
export { WorkflowsError, isWorkflowsError };
export type { Workflow, Step, Data } from "@makerkit/workflows-core";

const iso = (ms: number) => new Date(ms).toISOString();
function instant(value: string) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value)) ||
    iso(Date.parse(value.slice(0, 10))).slice(0, 10) !== value.slice(0, 10)
  )
    fail("INVALID_INPUT", "instant");
  return Date.parse(value);
}
function visible(state: State): Run {
  const {
    values: _values,
    input: _input,
    lease: _lease,
    reservationGeneration: _reservation,
    unlaunched: _unlaunched,
    sequence: _sequence,
    ...rest
  } = state;
  return snapshot(rest);
}
const terminal = (s: Status) =>
  s === "completed" || s === "cancelled" || s === "failed" || s === "uncertain";
function progress(s: State, now: number): Progress {
  const p: Progress = { status: s.status, sequence: s.sequence };
  const wait = s.wait;
  if (wait) {
    p.until = instant(wait.until);
    p.sleep = Math.max(0, p.until - now);
    if (wait.kind === "approval" || wait.kind === "event") p.event = "resume-" + s.sequence;
    if (wait.kind === "timer" && wait.relative) p.relative = true;
    if (wait.kind === "retry") p.retry = true;
  } else if (s.lease) p.sleep = Math.max(1, s.lease.until - now);
  return p;
}
async function read<T>(db: Session, bucket: Bucket, key: string, owner = ""): Promise<T> {
  const row = await db.get(bucket, owner, id(key));
  if (!row) fail("NOT_FOUND");
  return row.body as T;
}
function saveRun(db: Session, s: State, replace = true) {
  return db.put(
    {
      bucket: "run",
      owner: "",
      key: s.id,
      body: s,
      tag: s.workflowId,
      status: s.status,
      time: instant(s.startedAt),
    },
    replace,
  );
}
function requireVersion(n: string) {
  if (!/^[1-9]\d*$/.test(n) || !Number.isSafeInteger(Number(n))) fail("INVALID_INPUT", "revision");
  return n;
}
function safeInput(v: unknown): Data {
  if (!object(v)) fail("INVALID_INPUT");
  return snapshot(v, 65536);
}
export function createWorkflows<C>(options: Options<C>) {
  const { store, limits = {}, clock = systemClock, provider = "local" } = options;
  const registry = [...options.registry];
  // The provider namespace spans tenants, while a custom ID generator can be tenant-local.
  const instance = (runId: string, generation: number) =>
    provider === "local" ? "wf-" + runId + "-" + generation : "wf-" + crypto.randomUUID();
  const definitions = new Map(registry.map((a) => [signature(a.type, a.version), a]));
  if (definitions.size !== registry.length) fail("CONFLICT", "registration");
  const now = () => clock.now().getTime();
  const fresh = () => {
    const value = options.id?.() ?? crypto.randomUUID();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(value)) fail("INVALID_INPUT", "generatedId");
    return value;
  };
  function action(n: Step): Action<C> {
    return definitions.get(signature(n.type, n.version)) ?? fail("UNAVAILABLE");
  }
  function validate(raw: unknown) {
    const issues = validateWorkflow(raw, registry, {
      maxSteps: bounded(limits.steps ?? 250, 1000),
      context: options.contextFields ?? [],
    });
    if (!issues.some((i) => i.severity === "error")) {
      const w = parseWorkflow(raw);
      for (const n of w.nodes)
        if ((action(n).retry?.limit ?? 0) > (limits.retries ?? 10))
          issues.push({
            severity: "error",
            code: "limit",
            node: n.id,
            message: "Retry budget exceeded",
          });
      issues.push(...(options.validate?.(w) ?? []));
    }
    return issues;
  }
  function checked(w: Workflow) {
    const issues = validate(w);
    if (issues.some((i) => i.severity === "error"))
      throw new WorkflowsError("INVALID_DEFINITION", "Review the workflow.", {
        details: { codes: issues.map((i) => i.code) },
      });
    return w;
  }
  function trigger(w: Workflow) {
    if (w.mode !== "automation") fail("UNSUPPORTED");
    return w.nodes.find((n) => action(n).kind === "trigger") ?? fail("INVALID_DEFINITION");
  }
  function scope(tenantId: string, tx?: SqlExecutor) {
    // Cache only committed versions in this tenant and registry scope. Recheck access every time.
    const cache = new Map<string, { w: Workflow; graph: ReturnType<typeof indexWorkflow> }>();
    async function plan(db: Session, state: State) {
      if (state.protocol !== 1) fail("UNSUPPORTED");
      const key = JSON.stringify([state.workflowId, state.revision]);
      const found = cache.get(key);
      if (found) return found;
      const version = await read<Version>(db, "version", state.revision, state.workflowId);
      if (version.protocol !== 1) fail("UNSUPPORTED");
      const w = checked(version.definition);
      const entry = { w, graph: indexWorkflow(w) };
      if (cache.size >= 16) cache.delete(cache.keys().next().value!);
      cache.set(key, entry);
      return entry;
    }
    const actor = { actorId: id(options.actorId), tenantId: id(tenantId) };
    const atomic = <T>(work: (s: Session) => Promise<T>) => store.transaction(tenantId, tx, work);
    const standalone = () => {
      if (tx) fail("UNSUPPORTED", "transaction");
    };
    async function access(
      db: Session,
      operation: Access["operation"],
      extra: Partial<Omit<Access, "actor" | "operation" | "tx">> = {},
    ) {
      const spec = extra.step ? action(extra.step) : undefined;
      if (
        (await options.authorize({
          actor: { ...actor },
          operation,
          ...structuredClone(extra),
          ...(spec?.capability ? { capability: spec.capability } : {}),
          ...(db.sql ? { tx: db.sql } : {}),
        })) !== true
      )
        fail("NOT_FOUND");
    }
    async function once<T>(
      db: Session,
      kind: string,
      key: string,
      body: unknown,
      fn: () => Promise<T>,
    ) {
      const owner = kind;
      const request = canonical(body);
      const previous = await db.get("receipt", owner, id(key));
      if (previous) {
        const stored = previous.body as { request: string; result: T };
        if (request !== stored.request) fail("KEY_CONFLICT");
        return stored.result;
      }
      const result = await fn();
      await db.put({ bucket: "receipt", owner, key, body: { request, result } });
      return result;
    }
    async function page<T>(
      db: Session,
      q: Omit<Query, "limit">,
      params: Page,
      project: (body: unknown) => T,
    ) {
      const limit = bounded(params.limit ?? 25, 100);
      const cursor = params.cursor == null ? null : decodeCursor(params.cursor);
      const filter = canonical([actor, q]);
      if (
        params.cursor != null &&
        (!cursor ||
          cursor.filter !== filter ||
          typeof cursor.after !== "string" ||
          !/^\d{1,18}$/.test(cursor.after))
      )
        fail("INVALID_INPUT", "cursor");
      const rows = await db.scan({
        ...q,
        limit: limit + 1,
        ...(cursor ? { after: cursor.after as string } : {}),
      });
      const items = rows.slice(0, limit).map((r) => project(r.body));
      return {
        items,
        nextCursor:
          rows.length > limit ? encodeCursor({ after: rows[limit - 1]!.position, filter }) : null,
      };
    }
    const audit = (db: Session, owner: string, operation: string, revision: string) =>
      db.put({
        bucket: "audit",
        owner,
        key: fresh(),
        body: { operation, revision, actorId: actor.actorId, time: iso(now()) },
      });
    async function edit(
      mode: "save" | "publish" | "restore",
      input: { draft: Draft; expectedRevision: string; key: string },
      restore?: string,
    ) {
      const req = snapshot(input, 1572864);
      const workflowId = id(req.draft.definition.id);
      return atomic(async (db) => {
        await access(db, mode === "publish" ? "publish" : "save", { workflowId });
        return once(
          db,
          "edit",
          req.key,
          { mode, req, actor, restore: restore ?? null },
          async () => {
            const prev = (await db.get("flow", "", workflowId))?.body as Flow | undefined;
            if (prev?.archived || (prev?.revision ?? "") !== req.expectedRevision) fail("CONFLICT");
            if (!prev && limits.workflows !== undefined)
              await capacity(db, "flow", limits.workflows);
            const revision = String(Number(prev?.revision ?? 0) + 1);
            const source = restore
              ? await read<Version>(db, "version", requireVersion(restore), workflowId)
              : req.draft;
            const w = parseWorkflow(source.definition);
            w.revision = revision;
            const draft: Draft = {
              definition: w,
              ...(source.layout ? { layout: snapshot(source.layout, 262144) } : {}),
            };
            const flow: Flow = {
              draft,
              revision,
              enabled: prev?.enabled ?? false,
              archived: false,
              active: prev?.active ?? null,
            };
            let tag = (await db.get("flow", "", workflowId))?.tag ?? "";
            if (mode === "publish") {
              checked(w);
              for (const step of w.nodes) await access(db, "publish", { workflowId, step });
              if (!flow.enabled && limits.enabled !== undefined)
                await capacity(db, "flow", limits.enabled, ["enabled"]);
              tag =
                w.mode === "machine" ? "machine" : signature(trigger(w).type, trigger(w).version);
              flow.active = revision;
              flow.enabled = true;
            }
            await db.put(
              {
                bucket: "flow",
                key: workflowId,
                owner: "",
                body: flow,
                status: flow.enabled ? "enabled" : "disabled",
                tag,
              },
              true,
            );
            if (mode === "publish") {
              await db.put({
                bucket: "version",
                owner: workflowId,
                key: revision,
                body: { ...draft, publishedAt: iso(now()), actorId: actor.actorId, protocol: 1 },
              });
            }
            await audit(db, workflowId, mode, revision);
            return { revision, workflowId };
          },
        );
      });
    }
    async function capacity(
      db: Session,
      bucket: Bucket,
      max: number,
      statuses?: (string | undefined)[],
    ) {
      let left = bounded(max, 10000, 0);
      for (const status of statuses ?? [undefined]) {
        left -= (await db.scan({ bucket, limit: left + 1, ...(status ? { status } : {}) })).length;
        if (left <= 0) fail("LIMIT");
      }
    }
    async function enqueue(db: Session, s: State, kind: Dispatch["kind"]) {
      if (s.provider === "local") return;
      const work: Work = {
        id: fresh(),
        kind,
        provider: s.provider,
        tenantId,
        instanceId: s.instanceId,
        generation: s.generation,
        runId: s.id,
        status: "pending",
        attempts: 0,
        due: now(),
        ...(kind === "wake" ? { event: "resume-" + s.sequence } : {}),
      };
      await putWork(db, work, false);
    }
    const putWork = (db: Session, work: Work, replace = true) =>
      db.put(
        {
          bucket: "command",
          owner: "",
          key: work.id,
          body: work,
          status: work.status,
          time: work.due,
          tag: work.runId,
        },
        replace,
      );
    async function quota(db: Session, s: State, operation: "reserve" | "settle") {
      if (operation === "reserve") s.reservationGeneration = s.generation;
      await options.quota?.({
        actor: { ...actor },
        runId: s.id,
        workflowId: s.workflowId,
        status: s.status,
        operation,
        generation: s.reservationGeneration ?? s.generation,
        ...(db.sql ? { tx: db.sql } : {}),
      });
    }
    async function begin(
      db: Session,
      flow: Flow,
      key: string,
      input: Data,
      time: string,
      sourceId?: string,
      depth = 0,
    ) {
      if (!flow.enabled || !flow.active || flow.archived) fail("CONFLICT");
      const workflowId = flow.draft.definition.id;
      const revision = flow.active;
      const version = await read<Version>(db, "version", revision, workflowId);
      if (version.protocol !== 1) fail("UNSUPPORTED");
      const w = checked(version.definition);
      const step = trigger(w),
        spec = action(step);
      await access(db, "start", { workflowId, step, ...(sourceId ? { subject: sourceId } : {}) });
      const payload = safeInput(spec.parseInput ? spec.parseInput(input) : input);
      if (sourceId && spec.matches) {
        const matched = spec.matches(payload, step.config, sourceId);
        if (typeof matched !== "boolean") fail("INVALID_INPUT", "matches");
        if (!matched) return null;
      }
      if (limits.concurrent !== undefined)
        await capacity(db, "run", limits.concurrent, ["queued", "running", "waiting"]);
      const runId = fresh();
      const s: State = {
        id: runId,
        workflowId,
        revision,
        protocol: 1,
        startedAt: iso(now()),
        eventTime: time,
        triggerKey: key,
        depth,
        attempt: 0,
        sequence: 0,
        node: step.id,
        status: "queued",
        provider,
        instanceId: instance(runId, 0),
        unlaunched: true,
        generation: 0,
        input: payload,
        values: { $context: safeInput(options.variables?.({ ...actor }, db.sql) ?? {}) },
      };
      await quota(db, s, "reserve");
      await saveRun(db, s, false);
      await enqueue(db, s, "create");
      return runId;
    }
    async function authorizeStart(db: Session, runId: string, subject?: string) {
      const s = await read<State>(db, "run", runId);
      const version = await read<Version>(db, "version", s.revision, s.workflowId);
      await access(db, "start", {
        workflowId: s.workflowId,
        runId,
        step: trigger(version.definition),
        ...(subject ? { subject } : {}),
      });
      return s;
    }
    async function start(request: Start) {
      const req = snapshot(request);
      return atomic(async (db) => {
        await access(db, "start", { workflowId: id(req.workflowId) });
        const runId = await once(
          db,
          "start:" + req.workflowId,
          req.key,
          req,
          async () =>
            (await begin(
              db,
              await read<Flow>(db, "flow", req.workflowId),
              req.key,
              safeInput(req.input),
              iso(now()),
            )) ?? fail("INVALID_INPUT"),
        );
        const state = await authorizeStart(db, runId);
        await access(db, "read", { workflowId: state.workflowId, runId });
        return visible(state);
      });
    }
    async function accept(request: Trigger) {
      const event = snapshot(request);
      id(event.sourceId);
      const tag = signature(event.type, event.version);
      instant(event.eventTime);
      safeInput(event.input);
      bounded(event.depth ?? 0, 8, 0);
      return atomic(async (db) => {
        await access(db, "start", { subject: event.sourceId });
        const accepted = await once(db, "event:" + tag, event.key, event, async () => {
          const max = bounded(limits.matches ?? 32, 100);
          const rows = await db.scan({ bucket: "flow", status: "enabled", tag, limit: max + 1 });
          if (rows.length > max) fail("LIMIT");
          const ids: string[] = [];
          for (const row of rows) {
            const runId = await begin(
              db,
              row.body as Flow,
              event.key,
              safeInput(event.input),
              event.eventTime,
              event.sourceId,
              event.depth ?? 0,
            );
            if (runId) ids.push(runId);
          }
          return ids;
        });
        for (const runId of accepted) await authorizeStart(db, runId, event.sourceId);
        return accepted;
      });
    }
    async function record(
      db: Session,
      s: State,
      status: Attempt["status"],
      started: number,
      via?: string,
    ) {
      const summaries = options.summarize?.({
        node: s.node,
        status,
        input: snapshot(s.input),
        output: snapshot(s.values[s.node] ?? {}),
      });
      const entry: Attempt = {
        ...(summaries?.input ? { input: summaries.input.slice(0, 240) } : {}),
        ...(summaries?.output ? { output: summaries.output.slice(0, 240) } : {}),
        status,
        node: s.node,
        attempt: s.attempt,
        time: iso(started),
        duration: Math.max(0, now() - started),
        ...(via ? { via } : {}),
        ...(s.error ? { error: s.error } : {}),
        ...(s.wait ? { reason: s.wait.kind, nextAt: s.wait.until } : {}),
      };
      const attemptId = fresh();
      await db.put({ bucket: "attempt", owner: s.id, key: attemptId, body: entry });
      await options.observe?.({
        actor: { ...actor },
        runId: s.id,
        workflowId: s.workflowId,
        attemptId,
        entry: snapshot(entry),
        ...(db.sql ? { tx: db.sql } : {}),
      });
    }
    async function finish(db: Session, s: State) {
      if (terminal(s.status)) {
        s.completedAt = iso(now());
        await quota(db, s, "settle");
      }
      s.sequence++;
      delete s.lease;
      await saveRun(db, s);
      return progress(s, now());
    }
    async function rejected(
      db: Session,
      s: State,
      started: number,
      error: unknown,
      spec?: Action<C>,
    ) {
      delete s.wait;
      const code = isWorkflowsError(error) ? error.code : "PERMANENT";
      s.status = code === "UNCERTAIN" ? "uncertain" : "failed";
      s.error = code;
      if (
        code === "RETRY" &&
        spec?.retry &&
        s.attempt <= spec.retry.limit &&
        (spec.transactional || spec.replaySafe)
      ) {
        s.status = "waiting";
        s.wait = { kind: "retry", until: iso(now() + spec.retry.delayMs) };
      }
      await record(db, s, s.status === "uncertain" ? "uncertain" : "failed", started);
      return finish(db, s);
    }
    function continuation(values: State["values"], node: string, port: string, data?: Data) {
      const output = safeInput({ ...values[node], ...data, outcome: port });
      snapshot({ ...values, [node]: output }, 524288);
      return output;
    }
    async function advance(db: Session, s: State, n: Step, result: Result, started: number) {
      const r = snapshot(result, 131072);
      if (!object(r)) fail("INVALID_INPUT");
      const output = safeInput(r.output ?? {});
      const wait = r.wait;
      const links = (await plan(db, s)).graph.outgoing.get(n.id) ?? [];
      const port = r.port ?? "out";
      const edge = links.find((e) => e.output === port);
      const values = snapshot({ ...s.values, [n.id]: output }, 524288);
      if (wait) {
        if (r.port !== undefined) fail("INVALID_INPUT", "port");
        if (!["approval", "timer", "event"].includes(wait.kind)) fail("INVALID_INPUT", "wait");
        const ms = instant(wait.until) - now();
        if (ms > (limits.delayMs ?? 157680000000)) fail("LIMIT", "delay");
        if (wait.kind !== "timer") {
          id(wait.subject);
          id(wait.revision);
          if (!links.some((e) => e.output !== wait.timeoutPort)) fail("INVALID_INPUT", "signal");
          if (wait.timeoutPort !== undefined) {
            if (!links.some((e) => e.output === wait.timeoutPort)) fail("INVALID_INPUT", "timeout");
          }
          // Reserve room for every bare outcome, including a timeout. Only
          // the outcome string changes, so check the largest JSON encoding.
          const encoder = new TextEncoder();
          let largest = "",
            size = 0;
          for (const link of links) {
            const bytes = encoder.encode(JSON.stringify(link.output)).length;
            if (bytes > size) {
              largest = link.output;
              size = bytes;
            }
          }
          continuation(values, n.id, largest);
        } else if (links.length && !edge) fail("INVALID_INPUT", "timer");
        s.wait = wait;
        s.status = "waiting";
      } else if (!edge && (links.length || r.port !== undefined)) fail("INVALID_INPUT", "port");
      s.values = values;
      if (wait) await record(db, s, "waiting", started);
      else {
        delete s.wait;
        await record(db, s, "completed", started, edge?.id);
        if (edge) {
          s.node = edge.target;
          s.status = "running";
          s.attempt = 0;
        } else s.status = "completed";
      }
      return finish(db, s);
    }

    async function tick(runId: string, generation?: number): Promise<Progress> {
      standalone();
      const prepared = await atomic(async (db) => {
        const s = await read<State>(db, "run", runId);
        await access(db, "execute", { workflowId: s.workflowId, runId });
        if (s.provider !== provider) fail("UNSUPPORTED");
        const started = now();
        if (generation !== undefined && generation !== s.generation)
          return { status: "cancelled" as const, sequence: s.sequence };
        if (terminal(s.status) || (s.lease && s.lease.until > started)) return progress(s, started);
        let w: Workflow, n: Step, spec: Action<C>;
        try {
          const pinned = await plan(db, s);
          w = pinned.w;
          n = pinned.graph.nodes.get(s.node) ?? fail("INVALID_DEFINITION");
          spec = action(n);
          await access(db, "execute", { workflowId: s.workflowId, runId, step: n });
        } catch (e) {
          if (!isWorkflowsError(e) || e.retryable || e.code === "RETRY") throw e;
          return rejected(db, s, started, e);
        }
        if (s.lease) {
          if (!spec.replaySafe && !spec.transactional)
            return rejected(db, s, started, new WorkflowsError("UNCERTAIN", "Check effect"));
          if (s.attempt > (spec.retry?.limit ?? 0))
            return rejected(db, s, started, new WorkflowsError("LEASE_LOST", "Interrupted"));
          s.error = "LEASE_LOST";
          await record(db, s, "failed", started);
        }
        const wait = s.wait;
        if (wait) {
          const due = instant(wait.until) <= started;
          if (wait.kind === "approval" || wait.kind === "event") {
            const signal = (await db.get("signal", runId, n.id))?.body as Signal | undefined;
            if (!signal && !due) return progress(s, started);
            const port = signal?.port ?? wait.timeoutPort;
            if (!port)
              return rejected(db, s, started, new WorkflowsError("PERMANENT", "Timed out"));
            return advance(
              db,
              s,
              n,
              { port, output: { ...s.values[n.id], ...signal?.data, outcome: port } },
              started,
            );
          }
          if (!due) return progress(s, started);
          if (wait.kind === "timer")
            return advance(db, s, n, { output: s.values[n.id] ?? {} }, started);
          delete s.wait;
        }
        delete s.error;
        s.attempt++;
        s.status = "running";
        const token = fresh();
        s.lease = { token, until: started + (spec.timeoutMs ?? 30000) + 5000 };
        await saveRun(db, s);
        return { state: s, w, n, spec, token, started };
      });
      if (!("state" in prepared)) return prepared;
      const { state, w, n, spec, token, started } = prepared;
      const invocation = async (sql?: SqlExecutor) => {
        const input = spec.destinations
          ? mapFields(spec.destinations, n.config.mapping, spec.transforms, state.values)
          : state.input;
        const controller = new AbortController();
        const args: Invocation<C> = {
          actor: { ...actor },
          runId,
          workflowId: w.id,
          step: snapshot(n),
          context: options.context,
          now: iso(started),
          startedAt: state.startedAt,
          eventTime: state.eventTime,
          metadata: snapshot(w.meta ?? {}),
          depth: state.depth,
          values: snapshot(state.values),
          input: snapshot(input),
          config: snapshot(n.config),
          executionKey: canonical([tenantId, runId, n.id]),
          attempt: state.attempt,
          signal: controller.signal,
          ...(sql ? { tx: sql } : {}),
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(
                new WorkflowsError(
                  spec.replaySafe || spec.transactional ? "RETRY" : "UNCERTAIN",
                  "Timed out",
                ),
              );
            }, spec.timeoutMs ?? 30000);
          });
          const result = await Promise.race([spec.execute(args), timeout]);
          return spec.destinations && !result.output ? { ...result, output: input } : result;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
      const complete = async (db: Session, external?: Result) => {
        const s = await read<State>(db, "run", runId);
        if (s.generation !== state.generation || s.lease?.token !== token)
          return progress(s, now());
        if (spec.transactional) await access(db, "execute", { workflowId: w.id, step: n, runId });
        return advance(
          db,
          s,
          n,
          spec.transactional ? await invocation(db.sql) : external!,
          started,
        );
      };
      let externalDone = false;
      try {
        if (spec.transactional) return await atomic((db) => complete(db));
        const result = await invocation();
        externalDone = true;
        return await atomic((db) => complete(db, result));
      } catch (e) {
        return atomic(async (db) => {
          const s = await read<State>(db, "run", runId);
          if (s.generation !== state.generation || s.lease?.token !== token)
            return progress(s, now());
          const unsure =
            !spec.transactional &&
            !spec.replaySafe &&
            (externalDone || !isWorkflowsError(e) || e.code === "RETRY");
          return rejected(
            db,
            s,
            started,
            unsure ? new WorkflowsError("UNCERTAIN", "Check effect") : e,
            spec,
          );
        });
      }
    }
    async function signal(request: Signal) {
      const item = snapshot(request, 65536);
      return atomic(async (db) => {
        const s = await read<State>(db, "run", item.runId);
        const w = (await read<Version>(db, "version", s.revision, s.workflowId)).definition;
        const node = w.nodes.find((n) => n.id === item.node) ?? fail("NOT_FOUND");
        await access(db, "signal", {
          workflowId: s.workflowId,
          step: node,
          runId: s.id,
          subject: id(item.subject),
          revision: id(item.revision),
          port: id(item.port),
        });
        const old = await db.get("signal", s.id, item.node);
        if (old) {
          if (canonical(old.body) !== canonical(item)) fail("KEY_CONFLICT");
          return { status: "duplicate" as const };
        }
        const wait = s.wait;
        if (
          s.status !== "waiting" ||
          !wait ||
          !("subject" in wait) ||
          s.node !== item.node ||
          wait.subject !== item.subject ||
          wait.revision !== item.revision ||
          wait.timeoutPort === item.port ||
          !w.edges.some((e) => e.source === item.node && e.output === item.port) ||
          instant(wait.until) <= now()
        )
          fail("CONFLICT");
        if (item.data !== undefined) safeInput(item.data);
        continuation(s.values, item.node, item.port, item.data);
        await db.put({ bucket: "signal", owner: s.id, key: item.node, body: item });
        await enqueue(db, s, "wake");
        return { status: "accepted" as const };
      });
    }
    async function dispatch(adapter: Provider, leaseMs = 30000) {
      standalone();
      bounded(leaseMs, 3600000);
      if (adapter.name !== provider) fail("UNSUPPORTED");
      const work = await atomic(async (db) => {
        await access(db, "dispatch");
        const [row] = await db.scan({
          bucket: "command",
          status: "pending",
          provider,
          to: now() + 1,
          limit: 1,
        });
        if (!row) return null;
        const current = row.body as Work;
        const s = await read<State>(db, "run", current.runId);
        if (
          current.generation !== s.generation ||
          (terminal(s.status) && current.kind !== "cancel")
        ) {
          await putWork(db, { ...current, status: "delivered" });
          return false;
        }
        if (current.attempts >= 6) {
          delete current.token;
          await putWork(db, { ...current, status: "exhausted" });
          return false;
        }
        if (current.kind === "create" && s.unlaunched) {
          delete s.unlaunched;
          await saveRun(db, s);
        }
        current.token = fresh();
        current.due = now() + leaseMs;
        current.attempts++;
        await putWork(db, current);
        return current;
      });
      if (!work) return { status: work === null ? ("idle" as const) : ("done" as const) };
      let status: "done" | "retry" | "failed" = "done";
      try {
        const { kind, runId, tenantId, instanceId, generation, event } = work;
        await adapter.send({
          kind,
          runId,
          tenantId,
          instanceId,
          generation,
          ...(event ? { event } : {}),
        });
      } catch (e) {
        status =
          work.attempts >= 6 || (isWorkflowsError(e) && e.code === "PERMANENT")
            ? "failed"
            : "retry";
      }
      return atomic(async (db) => {
        const current = await read<Work>(db, "command", work.id);
        if (current.token !== work.token) return { status: "lease_lost" as const };
        delete current.token;
        current.status = ({ done: "delivered", retry: "pending", failed: "exhausted" } as const)[
          status
        ];
        current.due = now() + 1000 * 2 ** current.attempts;
        await putWork(db, current);
        return { status };
      });
    }
    async function control(runId: string, mode: "cancel" | "retry") {
      return atomic(async (db) => {
        const s = await read<State>(db, "run", runId);
        await access(db, mode, { workflowId: s.workflowId, runId });
        if (mode === "cancel") {
          if (terminal(s.status)) return visible(s);
          if (s.lease) {
            const step = (await plan(db, s)).graph.nodes.get(s.node) ?? fail("NOT_FOUND");
            const spec = action(step);
            if (!spec.transactional && !spec.replaySafe) {
              if (s.lease.until > now()) fail("CONFLICT");
              await rejected(db, s, now(), new WorkflowsError("UNCERTAIN", "Check effect"));
              return visible(s);
            }
          }
          s.status = "cancelled";
          delete s.error;
          delete s.wait;
          await record(db, s, "cancelled", now());
          if (!s.unlaunched) await enqueue(db, s, "cancel");
          await finish(db, s);
        } else {
          if (s.status !== "failed" || !["RETRY", "LEASE_LOST"].includes(s.error ?? ""))
            fail("UNSUPPORTED");
          const version = await read<Version>(db, "version", s.revision, s.workflowId);
          const step =
            checked(version.definition).nodes.find((n) => n.id === s.node) ?? fail("NOT_FOUND");
          await access(db, "retry", { workflowId: s.workflowId, runId, step });
          const spec = action(step);
          if (!spec.transactional && !spec.replaySafe) fail("UNSUPPORTED");
          if (limits.concurrent !== undefined)
            await capacity(db, "run", limits.concurrent, ["queued", "running", "waiting"]);
          if (s.provider !== provider) fail("UNSUPPORTED");
          s.generation++;
          s.instanceId = instance(s.id, s.generation);
          s.unlaunched = true;
          s.status = "queued";
          delete s.error;
          delete s.completedAt;
          await quota(db, s, "reserve");
          await saveRun(db, s);
          await enqueue(db, s, "create");
        }
        return visible(s);
      });
    }
    return {
      save: (req: { draft: Draft; expectedRevision: string; key: string }) => edit("save", req),
      publish: (req: { draft: Draft; expectedRevision: string; key: string }) =>
        edit("publish", req),
      async restore(workflowId: string, revision: string, expectedRevision: string, key: string) {
        const version = await getVersion(workflowId, revision);
        return edit("restore", { draft: version, expectedRevision, key }, revision);
      },
      async recover(key: string) {
        return atomic(async (db) => {
          const receipt = await db.get("receipt", "edit", id(key));
          if (!receipt) return null;
          const { request, result } = receipt.body as {
            request: string;
            result: { workflowId: string; revision: string };
          };
          const original = JSON.parse(request) as { actor: Access["actor"] };
          if (original.actor.actorId !== actor.actorId) fail("NOT_FOUND");
          await access(db, "read", { workflowId: result.workflowId });
          return result;
        });
      },
      async configure(
        workflowId: string,
        expectedRevision: string,
        mode: "enable" | "disable" | "archive",
      ) {
        return atomic(async (db) => {
          await access(db, "configure", { workflowId });
          const row = (await db.get("flow", "", id(workflowId))) ?? fail("NOT_FOUND");
          const flow = row.body as Flow;
          if (
            flow.archived ||
            flow.revision !== expectedRevision ||
            !["enable", "disable", "archive"].includes(mode) ||
            (mode === "enable" && !flow.active)
          )
            fail("CONFLICT");
          if (mode === "enable" && !flow.enabled && limits.enabled !== undefined)
            await capacity(db, "flow", limits.enabled, ["enabled"]);
          flow.archived = mode === "archive";
          flow.enabled = mode === "enable";
          flow.revision = String(Number(flow.revision) + 1);
          flow.draft.definition.revision = flow.revision;
          await db.put({ ...row, status: flow.enabled ? "enabled" : "disabled", body: flow }, true);
          await audit(db, workflowId, mode, flow.revision);
          return flow;
        });
      },
      get: (workflowId: string) =>
        atomic(async (db) => {
          await access(db, "read", { workflowId });
          return read<Flow>(db, "flow", workflowId);
        }),
      version: getVersion,
      versions: (workflowId: string, params: Page = {}) =>
        atomic(async (db) => {
          await access(db, "read", { workflowId });
          return page(
            db,
            { bucket: "version", owner: id(workflowId), reverse: true },
            params,
            (x) => x as Version,
          );
        }),
      history: (workflowId: string, params: Page = {}) =>
        atomic(async (db) => {
          await access(db, "read", { workflowId });
          return page(
            db,
            { bucket: "audit", owner: id(workflowId), reverse: true },
            params,
            (x) => x as { operation: string; actorId: string; time: string; revision: string },
          );
        }),
      list: (params: Page = {}) =>
        atomic(async (db) => {
          await access(db, "list");
          const result = await page(db, { bucket: "flow" }, params, (x) => x as Flow);
          for (const item of result.items)
            await access(db, "read", { workflowId: item.draft.definition.id });
          return result;
        }),
      start,
      accept,
      tick,
      signal,
      dispatch,
      cancel: (runId: string) => control(runId, "cancel"),
      retry: (runId: string) => control(runId, "retry"),
      run: getRun,
      async runs(
        params: Page & {
          workflowId?: string;
          revision?: string;
          status?: Status;
          from?: string;
          to?: string;
        } = {},
      ) {
        const { workflowId, revision, status, from, to } = snapshot(params);
        return atomic(async (db) => {
          await access(db, "list", workflowId ? { workflowId } : {});
          const result = await page(
            db,
            {
              bucket: "run",
              reverse: true,
              ...(workflowId ? { tag: id(workflowId) } : {}),
              ...(revision ? { revision: requireVersion(revision) } : {}),
              ...(status ? { status } : {}),
              ...(from ? { from: instant(from) } : {}),
              ...(to ? { to: instant(to) } : {}),
            },
            params,
            (x) => visible(x as State),
          );
          for (const run of result.items)
            await access(db, "read", { workflowId: run.workflowId, runId: run.id });
          return result;
        });
      },
      attempts: (runId: string, params: Page = {}) =>
        atomic(async (db) => {
          const s = await read<State>(db, "run", runId);
          await access(db, "read", { runId, workflowId: s.workflowId });
          return page(db, { bucket: "attempt", owner: runId }, params, (x) => x as Attempt);
        }),
      async drive(this: void, runId: string, max = 500) {
        bounded(max, 2000);
        let p = await tick(runId);
        for (let i = 1; i < max && p.status === "running" && !p.sleep; i++) p = await tick(runId);
        return p;
      },
      // Only replace a confirmed terminal provider instance behind an active application run.
      async redrive(this: void, runId: string, adapter: Provider, instanceId: string) {
        standalone();
        const prior = await getRun(runId);
        if (!adapter.status || adapter.name !== prior.provider) fail("UNSUPPORTED");
        if (prior.instanceId !== instanceId || terminal(prior.status)) fail("CONFLICT");
        const observation = await adapter.status(instanceId);
        if (!["complete", "errored", "terminated"].includes(observation)) fail("CONFLICT");
        return atomic(async (db) => {
          const s = await read<State>(db, "run", runId);
          if (
            terminal(s.status) ||
            s.instanceId !== instanceId ||
            (s.lease && s.lease.until > now())
          )
            fail("CONFLICT");
          const step = (await plan(db, s)).graph.nodes.get(s.node) ?? fail("NOT_FOUND");
          if (s.lease && !action(step).transactional && !action(step).replaySafe) fail("UNCERTAIN");
          await access(db, "retry", { runId, workflowId: s.workflowId, step });
          s.reservationGeneration ??= s.generation;
          if (s.provider !== provider) fail("UNSUPPORTED");
          s.generation++;
          s.instanceId = instance(s.id, s.generation);
          s.unlaunched = true;
          await saveRun(db, s);
          await enqueue(db, s, "create");
          return visible(s);
        });
      },
      async reconcile(this: void, runId: string, adapter: Provider) {
        standalone();
        const run = await getRun(runId);
        if (!adapter.status || adapter.name !== run.provider)
          return { status: "unsupported" as const };
        const observed = await adapter.status(run.instanceId);
        return {
          status: "observed" as const,
          run,
          observed,
          diverged:
            terminal(run.status) !== ["complete", "errored", "terminated"].includes(observed) ||
            (run.status === "completed" && observed !== "complete") ||
            ((run.status === "failed" || run.status === "uncertain") && observed !== "errored"),
        };
      },
      commands: (status: Work["status"], params: Page = {}) =>
        atomic(async (db) => {
          await access(db, "dispatch");
          return page(db, { bucket: "command", status, provider }, params, (x) => {
            const { token: _token, ...work } = x as Work;
            return work;
          });
        }),
      retryDispatch: (key: string) =>
        atomic(async (db) => {
          await access(db, "dispatch");
          const work = await read<Work>(db, "command", key);
          if (work.provider !== provider) fail("NOT_FOUND");
          if (work.status !== "exhausted") fail("CONFLICT");
          await putWork(db, { ...work, status: "pending", attempts: 0, due: now() });
        }),
    };
    async function getVersion(workflowId: string, revision: string) {
      return atomic(async (db) => {
        await access(db, "read", { workflowId });
        return read<Version>(db, "version", requireVersion(revision), id(workflowId));
      });
    }
    async function getRun(runId: string) {
      return atomic(async (db) => {
        const s = await read<State>(db, "run", runId);
        await access(db, "read", { workflowId: s.workflowId, runId });
        return visible(s);
      });
    }
  }
  return {
    forTenant(tenantId: string) {
      return {
        ...scope(tenantId),
        inTransaction(transaction: SqlExecutor) {
          if (!transaction) fail("INVALID_INPUT");
          const {
            tick: _tick,
            drive: _drive,
            dispatch: _dispatch,
            reconcile: _reconcile,
            redrive: _redrive,
            ...bound
          } = scope(tenantId, transaction);
          return bound;
        },
      };
    },
    validate,
  };
}
export type WorkflowsService<C = unknown> = ReturnType<typeof createWorkflows<C>>;
export type WorkflowsClient<C = unknown> = ReturnType<WorkflowsService<C>["forTenant"]>;
