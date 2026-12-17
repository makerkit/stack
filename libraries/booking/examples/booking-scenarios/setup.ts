import { createBooking } from "@makerkit/booking";
import { memoryAdapter } from "@makerkit/booking/memory";

export function createExample(tenantId: string) {
  const client = createBooking({ adapter: memoryAdapter() }).forTenant(tenantId);

  // Use the next UTC day so the same example stays runnable year-round.
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const date = tomorrow.toISOString().slice(0, 10);

  async function addResource(input: Parameters<typeof client.resources.create>[0]) {
    const resource = await client.resources.create(input);
    await client.schedules.create({
      resourceId: resource.id,
      isDefault: true,
      name: `${resource.name} hours`,
      timeZone: "UTC",
      rules: [],
      overrides: [{ date, intervals: [{ start: "09:00", end: "17:00" }] }],
    });
    return resource;
  }

  return { client, date, addResource };
}
