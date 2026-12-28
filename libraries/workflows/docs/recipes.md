# Application recipes

Run `pnpm test:unit` inside the Workflows workspace. The [integration code](../test/unit/integrations.test.ts) uses public SDKs against one disposable database and a separate Booking memory adapter. The [Forms and Notifications recipe](../examples/intake.ts) shows the transaction boundary for an existing form. The host owns event delivery and authenticated identity throughout.

## Qualify an enquiry

Publish an existing Stack Form with required name, work email, company, project, numeric budget, date and description fields. Bind a versioned AcceptancePolicy to that revision. Inside `accept` pass only finalized, authorized answers or a durable record reference to the Workflows client bound to `tx`. Use the submission ID as the stable event key. Throw if a required route cannot be accepted. Do not launch a provider or publish a customer email from the form transaction.

Use the [mapping example](../packages/core/README.md) for Organization and declare a numeric USD budget field. Connect a minimum-budget condition to two paths. At $5,000 a $7,500 enquiry creates a deal. At $9,000 the same amount creates a review task. Verify the selected owner belongs to the tenant's eligible sales team under lock. Persist the deal, assignment and task with stable tenant, run and node identities. Publish the inbox notification through the transaction-bound Notifications client. A later action can fail after the earlier deal has committed. Repair that step instead of recreating the deal. Return a relative timer, then lock the current deal after wake and skip the task when it is closed.

Map Project type to Organization and verify the resulting deal changes. In the companion MakerKit UI explorer, **Workflow Builder → Stack automations** runs this sequence with a real published form. Use **Test** for an isolated simulation. Submit twice with the same request identity to verify a lost receipt. The separate vendor example authorizes an amendment only after a changes-requested decision and carries `amendsSubmissionId` into the new Forms submission.

## Approve a purchase or vendor

The purchase recipe routes small amounts directly. For a larger one request the review through `approvals.inTransaction(tx)` and return a wait in the same step. The wait carries a subject, revision, deadline and optional timeout port. Lock the subject again at decision time. Check reviewer eligibility, subject version, approval ID and captured revision. Derive the outcome from the result of `decide`. Persist `signal` on the same executor. Any mismatch aborts the decision. A confirmed duplicate can replay the identical signal. A conflicting or late decision fails. Expire or cancel the application approval according to your own domain policy when the run ends.

For a vendor, route the international flag to compliance and domestic applications to procurement. Store approved or rejected inbox updates for the authenticated vendor recipient. A correction instead authorizes exactly the relevant amendment. A new submission requires a new review. An external event works similarly with `kind: "event"` and an authenticated source receipt. Keep a pending intake row if the signal predates the SQL wait. Provider wakes are hints.

## Remind a customer

Read the actual Booking result after creation. Preserve its ID, version and absolute start. Subtract the configured lead time, persist the absolute instant as a timer and sleep. At wake, read the booking again with current permission. Only the same confirmed version and time may proceed. Cancelled, moved or inaccessible appointments suppress the old reminder. A reschedule emits a new event keyed by the new booking version. For a wall-clock reminder use the application's time-zone resolver with an explicit daylight-saving gap/fold policy. Store the resolved instant, zone and policy. For recurring triggers use the application's scheduler and key each occurrence separately.

## Route support and import results

Open a Shared Inbox ticket backed by Conversations. Record the incoming message with a stable key. Emit an authorized category projection to Workflows. Execute rules in the declared order. The test matches billing before technical for a combined category and uses general as fallback. Re-read the ticket, check the assignee and use its current revision to assign it. Publish the recipient's inbox notice in the next step.

Stage, preview and commit with Imports. Once `report` says complete, send the committed `counts.rejected` and import ID. A rejected row differs from a failed batch that must be recovered first. The sample sends a single administrator notice and records completion in Workflows. Real senders run after commit.

## Emit a resource transition

Validate the resource graph against state specs. In the application's existing transition transaction lock the record and verify the supplied revision. Call `transition(graph, current, edgeId, permit)` with a synchronous predicate over the authorized permission and guard snapshot. Use the returned destination in the host's transition service. Keep the host authoritative for final states and explicitly permitted backward transitions. Multiple sources use one edge per source. Append the transition audit and accept the corresponding event with the committed resource revision as part of its stable key. A machine is never traversed as an automation.

## Integration map

| Stack libraries                               | Evidence and application responsibility                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Stack Kit, Workflows                          | Tested SQL, clocks, migrations, receipts, workers and deterministic simulation                                                 |
| Forms, Approvals, Notifications               | Tested in North Studio with actual published forms, authorized decisions, amendments and inbox writes. No real email           |
| Booking                                       | Tested creation, reschedule, cancellation and stale reminder suppression with the SDK memory adapter                           |
| Conversations, Shared Inbox                   | Tested receive, order, assign, fallback and team notification with PGlite                                                      |
| Imports                                       | Tested completion and rejected row counts with a synthetic host                                                                |
| Entitlements, Limits, Usage Metering          | Tested sample plan access, capacity reservation and idempotent usage                                                           |
| Change History, Bulk Operations, Data Exports | Application adapters can relay committed revision changes or completed jobs after authorization                                |
| Public Intake, Files                          | Application adapters can map an accepted request or authorized attachment reference to an event                                |
| Integrations, Messaging                       | Future delivery adapters should use tenant-owned connections, provider receipts, current consent and explicit refusal handling |

Continue to [operation and recovery](operations.md).
