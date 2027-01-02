# MakerKit Rules

![MakerKit Rules · @makerkit/rules](../../docs/artwork/rules/rules-wide.svg)

A customer asks about an invoice. Their team has enough seats to qualify for a
product specialist too. Rules recommends the first matching team and shows
both matches. A staff member can review the suggestion before assigning the
ticket.

Use the same function for preview and execution. You choose the record type,
visible fields, permitted outcomes and publication revision. Rules uses
`@makerkit/views` to check conditions and `@makerkit/stack-kit` for IDs and
errors. It runs entirely in memory without a database or UI.

## Run the examples

**Source preview.** From a Stack checkout containing `libraries/rules`, use
Node.js 24.11 or later in the 24.x line and the pnpm version in the root manifest.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter '@makerkit/rules...' build
node libraries/rules/examples/support.ts
node libraries/rules/examples/expenses.ts
pnpm exec vp run --filter '@makerkit/shared-inbox...' build
node libraries/rules/examples/inbox.ts
```

- [Support](examples/support.ts) pauses the product rule in a draft. The
  suggestion changes from Maya to Alex while the ticket stays unassigned.
  Confirming the published suggestion assigns Maya once.
- [Expenses](examples/expenses.ts) requests a receipt for a $1,000 expense.
  With a receipt attached, the recommendation changes to finance review.

To try the preview in another project, pack the three packages after building.

```sh
packages=$(mktemp -d)
pnpm --dir libraries/stack-kit pack --pack-destination "$packages"
pnpm --dir libraries/views pack --pack-destination "$packages"
pnpm --dir libraries/rules pack --pack-destination "$packages"
```

In the same shell, switch to the app's package directory and run
`npm install "$packages"/*.tgz`. The decision engine needs no migrations.

## Choose a destination

```ts
import { compileRules } from "@makerkit/rules";

type Lead = { company: { seats: number } };

const definition = {
  version: 1,
  fallback: "self-service",
  rules: [
    {
      id: "large",
      name: "Large teams",
      enabled: true,
      outcome: "sales",
      when: {
        match: "all",
        rules: [{ field: "seats", operator: "gte", values: ["100"] }],
      },
    },
  ],
};

const decide = compileRules(definition, {
  revision: "intake/7",
  outcomes: ["sales", "self-service"],
  fields: {
    seats: {
      type: "number",
      operators: ["gte"],
      read: (lead: Lead) => lead.company.seats,
    },
  },
});

const decision = decide({ company: { seats: 100 } }, "intake/7");
// decision.outcome is "sales", decision.ruleId is "large".
```

`compileRules` accepts an unknown definition so the server can validate stored
JSON or a submitted draft. The field name is a key in the server's catalog.
Only your reader chooses how to access the record. Build the catalog from the
current user's permissions and use complete, authorized records. Recompile
after a permission, schema, outcome or clock change.

The first enabled match wins. The trace lists each rule ID in array order and
one of `selected`, `overlap`, `miss` or `disabled`. Later matches explain overlap.
The fallback has `ruleId: null` and also works with zero rules. Treat rule IDs
and outcome keys as opaque identifiers. Keep traces visible only to authorized
reviewers.

## Field bindings

| Field type                                     | Reader result and comparison                                                                                                                                                                         |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`                                         | String. Case-insensitive equality, prefix, suffix and substring comparisons use JavaScript lowercasing.                                                                                              |
| `select`, `enum`, `status`, `user`, `relation` | String. Exact case-sensitive equality and membership. Supply `values` or `validateValue` for the allowed IDs.                                                                                        |
| `number`, `currency`, `percentage`             | Decimal string, bigint or finite number within the safe integer bounds. Use decimal strings for exact fractions and large amounts. Comparisons preserve scale and `between` includes both endpoints. |
| `boolean`                                      | Boolean. Use `true` or `false` with an empty values array.                                                                                                                                           |
| `date`, `dateTime`                             | A date label or ISO instant respectively, or a valid Date. Relative periods require a pinned `now`. Optional `zone` and `weekStart` follow Views.                                                    |
| `tags`, `multi`                                | An array of up to 1,000 strings. Use `any`, `all` or `none`.                                                                                                                                         |
| JSON                                           | Supply a custom compiler with an explicit operator list.                                                                                                                                             |

Return `null` for a known missing value. It matches `isNull` and, where
supported, `empty`. An empty string also matches `empty` on string fields.
Missing values fail negative comparisons such as `neq`. An evaluated
reader returning `undefined` or a wrong type stops the decision. Numbers
must serialize as ordinary signed decimals of up to 512 characters.
Use `"0.0000001"` for example, since JavaScript prints the number as `1e-7`.

### Supply a custom predicate

This binding accepts one date preset and compares dates in a calendar chosen
by the host. Capture the same day for preview and execution. For a different
calendar, zone or storage format, change the binding.

```ts
import type { RuleField } from "@makerkit/rules";

function renewalDay(today: string): RuleField<{ renewal: string | null }> {
  return {
    type: "date",
    operators: ["during"],
    validateValue: (value) => value === "today",
    compile: () => (account) => account.renewal === today,
  };
}
```

The compiler receives a validated condition with a frozen value list.
It must return a synchronous boolean predicate. Keep readers, decoders and
predicates pure. Perform I/O before evaluation and pass immutable facts.
Rules never evaluates submitted JavaScript. The host is responsible for
restricting callback costs and input sizes.

## Connect an editor

The definition uses the version 1 [Logic Engine](https://ui.makerkit.dev/docs/logic-engine)
shape. Map editor outcomes to their stable string keys. Share the same fields,
operators, option IDs and comparison semantics between client and server.
For example, a UI date preset needs an equivalent server binding. Test custom
bindings against the client preview.

- Use up to 50 rules with unique IDs. Each `when` is a nonempty `all` or `any`
  group. Each rule allows up to 30 conditions and three group levels below
  the root. Paused rules must still validate.
- IDs, names and outcome keys allow 1–128 UTF-16 code units. Revisions allow
  up to 255. Use well-formed, nonblank strings without control characters.
- Compile the entire draft before saving. Limit request size before parsing.
  Keep the draft separate from the published definition.

## Confirm the reviewed result

`version: 1` identifies the format. The **revision** identifies an immutable
publication scoped to the application, workspace and policy. Load its actual
revision independently of the expected revision supplied with the review.
Rules checks those values for equality. The host guarantees that a revision
always names the same definition, bindings and clock context.

1. Preview the published and draft decisions on the same authorized snapshot.
2. On explicit confirmation, recheck permissions, the current publication and
   the record version inside the write transaction. Recompute the decision
   and compare the outcome with the reviewed result.
3. Apply the change conditionally or enqueue an idempotent action in the same
   transaction. Use [Approvals](../approvals/README.md) for human
   decisions and [Workflows](../workflows/README.md) for durable steps.

Use `isRulesError(error, code)` to handle failures. `INVALID_INPUT` means a
definition or binding was refused. `REVISION_MISMATCH` requires a fresh review.
`EVALUATION_FAILED` means a reader or predicate failed. No failure selects the
fallback. Rules stores no data and dispatches no actions.

## Decision tables and simulations

`compileDecisionTable(definition, options)` uses the same version-one rows and
authorized catalog. Call `table.decide(record, expectedRevision)` or
`table.batch(records, expectedRevision)` for up to 500 records. A computed
field reader runs once per evaluated record, shared across conditions. Use a
fresh record for each changed snapshot. Custom predicates remain independent.

| Policy                                                          | Selection                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------- |
| `{ mode: "first" }`                                             | First matching row, the default                                     |
| `{ mode: "all" }`                                               | All matching rows, with distinct ordered destinations in `outcomes` |
| `{ mode: "priority", priorities: { urgent: 10, standard: 1 } }` | Highest matching priority                                           |
| `{ mode: "score", weights: { urgent: 10, standard: 1 } }`       | Largest sum of matching weights per destination                     |

Include every row ID exactly once in the priority or weight map. Use integers
from −1,000,000 to 1,000,000. Earlier matches win ties. Fallback applies only
when no row matches. `conflict` flags different matching destinations even
when a policy resolves the choice. `matches` retains row IDs and destinations.

Tables evaluate all enabled conditions by default, so a later failed reader
refuses the whole record. The original `compileRules` also visits later rows
and retains short-circuiting within each group. For first-match tables only,
`evaluation: "fast"` may skip conditions and later rows after a winner.
It returns `complete: false`. Never use it to establish absence of conflicts.
Supply `explainFields` only for fields the reviewer can inspect. Condition
explanations contain field and rule IDs, operator and match flag. They omit
values and all fields by default. Keep the entire trace access-controlled.

1. Pass an editor snapshot with `tenantId`, `policyId`, `baseRevision`,
   fresh `revision`, `policy` and `definition` to `draftRules(input, catalog)`.
   The result is detached and frozen. An initial policy has a null base.
2. Run `simulateRules(samples, before, after)` with authorized historical
   `{ id, record }` pairs and two `{ table, revision }` objects. It compares
   ordered destinations and reports conflicts on that sample.
3. Under a host policy lock, recheck permissions and call
   `publishRules({tenantId, policyId, currentRevision, expectedSourceRevision, revision, draft}, catalog)`.
   Load the draft and current revision independently of the review.
   Persist the returned snapshot and move the publication pointer atomically.
4. To restore a previous publication, use `rollbackRules` with `previous` and
   `expectedRevision` in place of `draft`. Allocate a fresh ID every time.
   Enforce revision uniqueness in your store and revalidate the current catalog.

[Shared Inbox routing](examples/route-inbox.ts) demonstrates an application
transaction that verifies the staff role, ticket and policy revisions, skill,
eligibility and available capacity. The [fixture](examples/inbox.ts) uses
Shared Inbox's in-memory PostgreSQL harness, with two tickets competing for
one billing slot. Production hosts also release capacity on closure or transfer.
Keep durable follow-up actions in Workflows.
