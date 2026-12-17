# Booking examples

Run these TypeScript scenarios from the repository checkout. Each creates an
independent in-memory tenant and checks its booking results. No database,
credentials, or application setup is required.

| Scenario                                        | What it shows                                                                                             |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [Clinic](booking-scenarios/clinic.ts)           | Find a slot for a clinician and a room, reserve both while pending, then approve the request.             |
| [Fitness class](booking-scenarios/class.ts)     | Share a four-seat class across two customers, hold the last two seats during checkout, then confirm them. |
| [Recording studio](booking-scenarios/studio.ts) | Create a weekly series, enforce the daily quota, and cancel one occurrence independently.                 |

From the repository root, install dependencies and build the workspace packages.
Then run each scenario by name.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm exec vp run --no-cache --filter @makerkit/booking-examples clinic
pnpm exec vp run --no-cache --filter @makerkit/booking-examples class
pnpm exec vp run --no-cache --filter @makerkit/booking-examples studio
```

Each run ends with one line, for example:

```text
Clinic visit: pending → confirmed at 2026-12-17T09:00:00.000Z
Class: all 4 seats reserved at 2026-12-17T10:00:00.000Z
Studio: created 3 sessions and cancelled the second
```

The scenarios share [`setup.ts`](booking-scenarios/setup.ts), which creates the
in-memory client and a helper that adds a resource open from 09:00 to 17:00 UTC
tomorrow.

Start with the scenario closest to your app and move its service calls into your
server code. For persistent storage, configure the PostgreSQL or Drizzle
adapter in place of the example's memory adapter. See the
[production setup](../README.md#production-setup) for migration and startup checks.
