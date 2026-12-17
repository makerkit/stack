import { expect, it } from "vite-plus/test";
import type { MigrationClient } from "./session.ts";
import { insertOnlyCommands } from "./insert-only-commands.ts";

/** Sequential duration constraint regressions, shared with real PostgreSQL. */
export function durationCapSuite(
  fixture: (run: (client: MigrationClient) => Promise<void>) => Promise<void>,
): void {
  it("DEC012: SQL accepts 527040 minutes and rejects 527041 minutes", async () => {
    await fixture(async (client) => {
      await client.query(`INSERT INTO booking.booking_types
        (tenant_id, id, name, duration_minutes) VALUES ('a', 'direct', 'Stay', 527040)`);
      await expect(
        client.query(
          "UPDATE booking.booking_types SET duration_minutes = 527041 WHERE tenant_id = 'a' AND id = 'direct'",
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  it("DEC012: bookingType.upsert rejects 527041 as command_invalid and accepts the cap", async () => {
    await fixture(async (client) => {
      const command = insertOnlyCommands("bt")[2]!;
      if (command.type !== "bookingType.upsert") throw new Error("booking type fixture required");

      for (const durationMinutes of [527_041, 527_040]) {
        const payload = JSON.stringify({
          v: 1,
          ...command,
          bookingType: { ...command.bookingType, durationMinutes, assignments: [] },
        });
        const result = client.query("SELECT booking.execute_command($1::jsonb) AS result", [
          payload,
        ]);

        if (durationMinutes > 527_040) {
          await expect(result).rejects.toMatchObject({ code: "22023", message: "command_invalid" });
        } else {
          expect((await result).rows[0]?.result).toMatchObject({ ok: true });
        }
      }
      expect(
        (await client.query("SELECT duration_minutes FROM booking.booking_types")).rows,
      ).toEqual([{ duration_minutes: 527_040 }]);
    });
  });
}
