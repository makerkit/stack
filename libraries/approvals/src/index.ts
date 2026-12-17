import { assertId, decodeCursor, encodeCursor } from "@makerkit/stack-kit";
import type { Clock, JsonObject } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { assertReadCommitted } from "@makerkit/stack-kit/sql";
import { ApprovalsError, invalidInput, rethrowIsolation } from "./errors.ts";

export type { ApprovalsErrorCode } from "./errors.ts";
export { ApprovalsError, isApprovalsError } from "./errors.ts";

/** One workflow type: its decision vocabulary and whether requesters may review themselves. */
export type ApprovalDefinition = {
  readonly decisions: readonly [string, ...string[]];
  readonly allowSelfDecision?: boolean;
};
/** Workflow types by name. Pass them as a literal so types and decisions are checked. */
export type ApprovalDefinitions = { readonly [type: string]: ApprovalDefinition };
/** The workflow type names of `D`. */
export type ApprovalType<D extends ApprovalDefinitions> = keyof D & string;
/** The decisions workflow `T` of `D` accepts. */
export type ApprovalDecision<
  D extends ApprovalDefinitions,
  T extends ApprovalType<D> = ApprovalType<D>,
> = D[T]["decisions"][number];

/** The subject an approval reviews, within a tenant. */
export type ApprovalScope<T extends string = string> = {
  tenantId: string;
  type: T;
  subjectId: string;
};
/** One approval of workflow `T` whose decision is one of `Decision`. */
export type ApprovalRecord<
  T extends string = string,
  Decision extends string = string,
> = ApprovalScope<T> & {
  id: string;
  subjectVersion: string;
  requestedBy: string;
  assigneeId: string | null;
  decision: Decision | null;
  decidedBy: string | null;
  revision: number;
  /** When it was requested, ISO 8601 UTC. */
  createdAt: string;
};
/** An approval of `D`'s workflows, discriminated by `type`. */
export type Approval<D extends ApprovalDefinitions = ApprovalDefinitions> = {
  [T in ApprovalType<D>]: ApprovalRecord<T, ApprovalDecision<D, T>>;
}[ApprovalType<D>];
/** An approval of workflow `T`. */
export type ApprovalOf<D extends ApprovalDefinitions, T extends ApprovalType<D>> = ApprovalRecord<
  T,
  ApprovalDecision<D, T>
>;
/** One entry of an approval's append-only history. */
export type ApprovalEvent = {
  key: string;
  action: "request" | "assign" | "decide";
  actorId: string;
  /** The assignee for `request` and `assign`, the decision for `decide`. */
  value: string | null;
  revision: number;
  /** ISO 8601 UTC. */
  createdAt: string;
};

type Subject<T extends string> = { type: T; subjectId: string };
export type ApprovalRequest<T extends string = string> = Subject<T> & {
  /** Idempotency key, unique per subject. */
  key: string;
  actorId: string;
  subjectVersion: string;
  assigneeId?: string;
};
export type ApprovalTransition<T extends string = string> = Subject<T> & {
  approvalId: string;
  actorId: string;
  /** Idempotency key, unique per approval. */
  key: string;
  expectedRevision: number;
};
export type ApprovalRead<T extends string = string> = Subject<T> & { id: string; actorId: string };
export type HistoryOptions = { cursor?: string | null; limit?: number };

export type RequestResult<A> = { status: "created" | "duplicate"; approval: A };
/** `stale` means another mutation won; `approval` is the current state to retry from. */
export type TransitionResult<A> = { status: "applied" | "duplicate" | "stale"; approval: A };
export type HistoryPage = { items: ApprovalEvent[]; nextCursor: string | null };

export type ApprovalOperation = "request" | "read" | "assign" | "decide";
/** What the host's authorization hook receives. */
export type ApprovalAuthorization<D extends ApprovalDefinitions = ApprovalDefinitions> = {
  actor: { tenantId: string; actorId: string };
  operation: ApprovalOperation;
  subject: Subject<ApprovalType<D>>;
  /** The locked approval, or `null` for `request`. */
  approval: Approval<D> | null;
  /** The intended assignee for `request` and `assign`, the decision for `decide`. */
  target: string | null;
  /** The operation's transaction, for transaction-scoped permission reads. */
  tx: SqlExecutor;
};

/** A stored approval before the service narrows its type and decision. */
export type StoredApproval = ApprovalRecord;
export type StoredRequest = ApprovalScope & {
  key: string;
  actorId: string;
  subjectVersion: string;
  assigneeId: string | null;
  createdAt: Date | null;
};

/** Storage operations bound to one transaction. */
export interface ApprovalsStoreTransaction {
  readonly executor: SqlExecutor;
  request(
    input: StoredRequest,
  ): Promise<
    { status: "created" | "duplicate"; approval: StoredApproval } | { status: "key_conflict" }
  >;
  get(scope: ApprovalScope, id: string, lock?: boolean): Promise<StoredApproval | null>;
  event(approval: StoredApproval, key: string): Promise<ApprovalEvent | null>;
  /** Applies the event if the approval is still at its revision and undecided; else `null`. */
  update(
    approval: StoredApproval,
    event: Omit<ApprovalEvent, "createdAt"> & { createdAt: Date | null },
  ): Promise<StoredApproval | null>;
  /** Events after `afterRevision` and no newer than the approval's revision. */
  history(approval: StoredApproval, afterRevision: number, limit: number): Promise<ApprovalEvent[]>;
}

/** Approvals storage; `postgresApprovalsStore` from `./postgres` implements it. */
export interface ApprovalsStore {
  transaction<T>(work: (tx: ApprovalsStoreTransaction) => Promise<T>): Promise<T>;
  inTransaction(tx: SqlExecutor): ApprovalsStoreTransaction;
}

export type ApprovalsOptions<D extends ApprovalDefinitions> = {
  store: ApprovalsStore;
  definitions: D;
  authorize(request: ApprovalAuthorization<D>): boolean | Promise<boolean>;
  /** Stamps request and event times. Defaults to the database clock. */
  clock?: Clock;
};

/** Tenant-scoped approval operations. */
export interface ApprovalsClient<D extends ApprovalDefinitions = ApprovalDefinitions> {
  request<T extends ApprovalType<D>>(
    input: ApprovalRequest<T>,
  ): Promise<RequestResult<ApprovalOf<D, T>>>;
  get<T extends ApprovalType<D>>(input: ApprovalRead<T>): Promise<ApprovalOf<D, T> | null>;
  history<T extends ApprovalType<D>>(
    input: ApprovalRead<T> & HistoryOptions,
  ): Promise<HistoryPage | null>;
  assign<T extends ApprovalType<D>>(
    input: ApprovalTransition<T> & { assigneeId: string | null },
  ): Promise<TransitionResult<ApprovalOf<D, T>>>;
  decide<T extends ApprovalType<D>>(
    input: ApprovalTransition<T> & { decision: ApprovalDecision<D, T> },
  ): Promise<TransitionResult<ApprovalOf<D, T>>>;
  /** The same operations inside a host transaction. */
  inTransaction(tx: SqlExecutor): ApprovalsClient<D>;
}

export interface ApprovalsService<D extends ApprovalDefinitions = ApprovalDefinitions> {
  forTenant(tenantId: string): ApprovalsClient<D>;
}

type Policy = { decisions: ReadonlySet<string>; allowSelfDecision: boolean };

const defaultHistoryPage = 50;
const maxHistoryPage = 100;

const fail = (issue: { path: string; reason: string }) => invalidInput(issue.path, issue.reason);
const notFound = () => new ApprovalsError("NOT_FOUND", "Approval not found.");

function assertRevision(revision: unknown): void {
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw invalidInput("expectedRevision", "not_revision");
  }
}

function pageSize(limit: unknown): number {
  if (limit === undefined) return defaultHistoryPage;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > maxHistoryPage
  ) {
    throw invalidInput("limit", "out_of_range");
  }
  return limit;
}

const isPosition = (position: JsonObject): position is { revision: number } =>
  typeof position["revision"] === "number" && Number.isSafeInteger(position["revision"]);

/** The first page starts after revision -1, so it includes the request event (revision 0). */
function afterRevision(cursor: string | null | undefined): number {
  if (cursor === undefined || cursor === null) return -1;
  const position = decodeCursor(cursor, isPosition);
  if (position === null) throw invalidInput("cursor", "malformed");
  return position.revision;
}

/**
 * Creates the Approvals service. Pass `definitions` as a literal: workflow types and their
 * decisions become literal types, so a misspelled type or decision fails to compile.
 */
export function createApprovals<const D extends ApprovalDefinitions>(
  options: ApprovalsOptions<D>,
): ApprovalsService<D> {
  const { store, clock } = options;
  const policies = new Map<string, Policy>(
    Object.entries(options.definitions).map(([type, definition]) => [
      type,
      {
        decisions: new Set(definition.decisions),
        allowSelfDecision: definition.allowSelfDecision === true,
      },
    ]),
  );
  // A previous deployment may have written a decision the current vocabulary omits.
  // Check it before narrowing the record for either a caller or a policy callback.
  function typed<A>(approval: StoredApproval): A {
    const policy = policies.get(approval.type);
    if (!policy || (approval.decision !== null && !policy.decisions.has(approval.decision))) {
      throw new ApprovalsError(
        "INCOMPATIBLE_DEFINITION",
        "The workflow does not include this stored decision.",
      );
    }
    return approval as A;
  }

  function createdAt(): Date | null {
    if (!clock) return null;
    const date = clock.now();
    if (
      !(date instanceof Date) ||
      !Number.isFinite(date.getTime()) ||
      date.getUTCFullYear() < 1 ||
      date.getUTCFullYear() > 9999
    ) {
      throw invalidInput("clock", "invalid_date");
    }
    return new Date(date.getTime());
  }

  /** Validates the subject and actor, then returns the workflow policy for the type. */
  function policyFor(input: Subject<string> & { actorId: string }): Policy {
    assertId(input.type, "type", fail);
    assertId(input.subjectId, "subjectId", fail);
    assertId(input.actorId, "actorId", fail);
    const policy = policies.get(input.type);
    if (!policy) throw invalidInput("type", "unknown_type");
    return policy;
  }

  function forTenant(tenantId: string): ApprovalsClient<D> {
    assertId(tenantId, "tenantId", fail);
    const scopeOf = (subject: Subject<string>): ApprovalScope => ({
      tenantId,
      type: subject.type,
      subjectId: subject.subjectId,
    });

    function client(bound: ApprovalsStoreTransaction | null): ApprovalsClient<D> {
      const run = <T>(work: (tx: ApprovalsStoreTransaction) => Promise<T>): Promise<T> =>
        bound ? work(bound) : store.transaction(work);

      async function allowed(
        tx: ApprovalsStoreTransaction,
        input: Subject<string> & { actorId: string },
        operation: ApprovalOperation,
        approval: StoredApproval | null,
        target: string | null,
      ): Promise<boolean> {
        const verdict = await options.authorize({
          actor: { tenantId, actorId: input.actorId },
          operation,
          subject: { type: input.type, subjectId: input.subjectId },
          approval: approval === null ? null : typed<Approval<D>>({ ...approval }),
          target,
          tx: tx.executor,
        });
        return verdict === true;
      }

      async function transition<A>(
        command: ApprovalTransition,
        action: "assign" | "decide",
        value: string | null,
      ): Promise<TransitionResult<A>> {
        if (typeof command !== "object" || command === null)
          throw invalidInput("input", "not_object");
        // Copy the input so the store records exactly what the policy reviewed.
        const input = { ...command };
        const policy = policyFor(input);
        assertId(input.approvalId, "approvalId", fail);
        assertId(input.key, "key", fail);
        if (value !== null) assertId(value, action === "decide" ? "decision" : "assigneeId", fail);
        assertRevision(input.expectedRevision);
        if (action === "decide" && (value === null || !policy.decisions.has(value))) {
          throw invalidInput("decision", "unknown_decision");
        }

        return run(async (tx) => {
          // Authorization runs with the approval locked; it must see concurrent commits.
          await assertReadCommitted(tx.executor).catch(rethrowIsolation);
          async function currentApproval() {
            const current = await tx.get(scopeOf(input), input.approvalId, true);
            if (!current || !(await allowed(tx, input, action, current, value))) throw notFound();
            return current;
          }

          async function checkReplay(current: StoredApproval): Promise<TransitionResult<A> | null> {
            // A sibling in this transaction can run between reads despite the row lock.
            // Check the key after reading the revision, including after a lost update.
            const prior = await tx.event(current, input.key);
            if (!prior) return null;
            const latest = prior.revision > current.revision ? await currentApproval() : current;
            const sameMutation =
              prior.action === action && prior.actorId === input.actorId && prior.value === value;
            if (!sameMutation) {
              throw new ApprovalsError("KEY_CONFLICT", "The key was used for another mutation.");
            }
            return { status: "duplicate", approval: typed<A>(latest) };
          }

          const approval = await currentApproval();
          const prior = await checkReplay(approval);
          if (prior) return prior;

          if (approval.revision !== input.expectedRevision) {
            return { status: "stale", approval: typed<A>(approval) };
          }
          if (approval.decision !== null) {
            throw new ApprovalsError("ALREADY_DECIDED", "The approval is already decided.");
          }
          if (action === "decide") assertMayDecide(policy, approval, input.actorId);

          const updated = await tx.update(approval, {
            key: input.key,
            actorId: input.actorId,
            value,
            action,
            revision: approval.revision + 1,
            createdAt: createdAt(),
          });
          if (updated) return { status: "applied", approval: typed<A>(updated) };

          // Losing the revision check may mean the winning command used our key.
          const current = await currentApproval();
          const winner = await checkReplay(current);
          if (winner) return winner;
          return { status: "stale", approval: typed<A>(current) };
        });
      }

      async function read(tx: ApprovalsStoreTransaction, input: ApprovalRead) {
        const approval = await tx.get(scopeOf(input), input.id);
        if (!approval) return null;
        return (await allowed(tx, input, "read", approval, null)) ? approval : null;
      }

      return {
        async request<T extends ApprovalType<D>>(command: ApprovalRequest<T>) {
          const input = { ...command };
          policyFor(input);
          assertId(input.key, "key", fail);
          assertId(input.subjectVersion, "subjectVersion", fail);
          if (input.assigneeId !== undefined) assertId(input.assigneeId, "assigneeId", fail);
          const assigneeId = input.assigneeId ?? null;

          return run(async (tx): Promise<RequestResult<ApprovalOf<D, T>>> => {
            if (!(await allowed(tx, input, "request", null, assigneeId))) throw notFound();
            const result = await tx.request({
              ...scopeOf(input),
              key: input.key,
              actorId: input.actorId,
              subjectVersion: input.subjectVersion,
              assigneeId,
              createdAt: createdAt(),
            });
            if (result.status === "key_conflict") {
              throw new ApprovalsError("KEY_CONFLICT", "The key was used for another request.");
            }
            // Request permission alone may create an approval; reading an existing one needs read permission.
            if (
              result.status === "duplicate" &&
              !(await allowed(tx, input, "read", result.approval, null))
            ) {
              throw notFound();
            }
            return { status: result.status, approval: typed(result.approval) };
          });
        },
        async get<T extends ApprovalType<D>>(command: ApprovalRead<T>) {
          const input = { ...command };
          policyFor(input);
          assertId(input.id, "id", fail);
          return run(async (tx) => {
            const approval = await read(tx, input);
            return approval === null ? null : typed<ApprovalOf<D, T>>(approval);
          });
        },
        async history(command) {
          const input = { ...command };
          policyFor(input);
          assertId(input.id, "id", fail);
          const limit = pageSize(input.limit);
          const after = afterRevision(input.cursor);
          return run(async (tx) => {
            const approval = await read(tx, input);
            if (!approval) return null;
            // Fetch one extra event to learn whether another page follows.
            const events = await tx.history(approval, after, limit + 1);
            const items = events.slice(0, limit);
            const last = items.at(-1);
            const more = events.length > limit && last !== undefined;
            return { items, nextCursor: more ? encodeCursor({ revision: last.revision }) : null };
          });
        },
        assign: (input) => transition(input, "assign", input?.assigneeId),
        decide: (input) => transition(input, "decide", input?.decision),
        inTransaction: (tx) => client(store.inTransaction(tx)),
      };
    }

    return client(null);
  }

  return { forTenant };
}

function assertMayDecide(policy: Policy, approval: StoredApproval, actorId: string): void {
  // Requesters may not review their own request unless the workflow allows it.
  if (!policy.allowSelfDecision && actorId === approval.requestedBy) {
    throw new ApprovalsError("FORBIDDEN", "Requesters may not decide their own request.", {
      details: { reason: "self_decision" },
    });
  }
  if (approval.assigneeId !== null && actorId !== approval.assigneeId) {
    throw new ApprovalsError("FORBIDDEN", "Only the assignee may decide.", {
      details: { reason: "not_assignee" },
    });
  }
}
