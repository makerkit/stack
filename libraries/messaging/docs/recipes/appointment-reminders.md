# Move an appointment and replace its reminder

Use [Booking](../../../booking/README.md#transactions) and [Messaging](../../README.md)
in one PostgreSQL database. If the new slot is unavailable, the customer keeps the
original appointment and reminder. If publication fails, the move rolls back too.

Install both libraries' migrations in their own schemas. Build the clients with
the same root executor from [Stack Kit](../../../stack-kit/README.md#executors).
Use a Booking service without after hooks for a caller-owned transaction.

Use the same schedule key when the appointment is first confirmed and each time
it moves. Booking's version orders replacements. The host only needs to resolve
the recipient from the authorized appointment. Lock that mapping in the same
transaction if the appointment can change recipients.

```ts
import type { BookingService } from "@makerkit/booking";
import type { MessagingService } from "@makerkit/messaging";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

declare const executor: TransactionalSqlExecutor;
declare const booking: BookingService<SqlExecutor>;
declare const messaging: MessagingService;

type Appointment = { tenantId: string; bookingId: string };
declare function recipientFor(tx: SqlExecutor, appointment: Appointment): Promise<string>;

export async function moveAppointment(
  appointment: Appointment,
  expectedVersion: number,
  startsAt: string,
  requestKey: string,
) {
  const { tenantId, bookingId } = appointment;
  const staff = booking.forTenant(tenantId).staff();

  return executor.transaction(async (tx) => {
    const recipientId = await recipientFor(tx, appointment);
    const moved = await staff.bookings.reschedule(
      { id: bookingId, startsAt, idempotencyKey: requestKey },
      { transaction: tx, expectedVersion, policy: { gapMinutes: 10 } },
    );

    // A successful replay can return the current version after another move.
    if (moved.version !== expectedVersion + 1 || moved.status !== "confirmed") return moved;

    const messages = messaging.forTenant(tenantId).inTransaction(tx);
    const next = await messages.schedule({
      recipientId,
      subject: `appointment/${bookingId}`,
      topic: "appointment_reminder",
      channel: "whatsapp",
      scheduleKey: "one_hour_before",
      version: moved.version,
      payload: { bookingId },
      sendAt: new Date(Date.parse(moved.startsAt) - 60 * 60 * 1000),
      expiresAt: moved.startsAt,
    });
    if (next.status === "stale") throw new Error("Refresh the appointment before moving it.");
    return moved;
  });
}
```

Use a stable request key for retries. Use compact booking IDs so the derived subject
fits the 255-character limit. A reminder less than an hour away becomes due
immediately. Pass the same gap policy when previewing candidate slots.

If a reminder was originally created with `publish`, cancel that ID when switching
to `schedule`. The two key spaces are independent. If a recipient changes, cancel
the previous recipient's reminder before scheduling for the new one.

Run `messaging.deliverNext` outside the transaction. In [`canSend`](../../README.md#deliver-due-messages),
look up the appointment in the delivery's tenant. Skip when its version differs
from `delivery.version`, the booking is no longer confirmed, the recipient has
changed or consent has been withdrawn. A send already in progress cannot be recalled.
