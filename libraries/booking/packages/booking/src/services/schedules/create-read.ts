import { configurationResult, scheduleSnapshot } from "../../internal/configuration-result.ts";
import { assertBoolean, assertIdentifier, snapshotInput } from "../../internal/validation.ts";
import { assertCommandSucceeded } from "../../internal/command-result.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { BookingError } from "@makerkit/booking-core";
import { createOperationContext } from "../../internal/context.ts";
import { validatePagination } from "../../internal/pagination.ts";
import { validateScheduleCreation } from "./validation.ts";
import { updateSchedule } from "./update.ts";
import type { Schedule } from "@makerkit/booking-core";
import type { ServiceContext } from "../../internal/context.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { OperationOptions } from "../../options.ts";
import type { SchedulesNamespace } from "../../namespaces/schedules.ts";

/** Creates tenant-scoped schedule services over atomic adapter commands. */
export function createSchedulesNamespace<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): Pick<SchedulesNamespace<Tx>, "create" | "get" | "update" | "list"> {
  async function getSchedule(
    id: string,
    options: OperationOptions<Tx> | undefined,
  ): Promise<Schedule> {
    const schedule = await context.adapter.read.schedules.get({ tenantId, id }, options);
    if (schedule === null) {
      throw new BookingError("NOT_FOUND", "Schedule not found");
    }

    return schedule;
  }

  return {
    create: async (input, options) => {
      input = snapshotInput(input);
      const definition = validateScheduleCreation(input);
      const adapterOptions = validateOperationOptions(context, options);
      const operation = createOperationContext(context, tenantId);

      if (input.resourceId !== undefined) {
        const resource = await context.adapter.read.resources.get(
          { tenantId, id: input.resourceId },
          adapterOptions,
        );
        if (resource === null) {
          throw new BookingError("NOT_FOUND", "Resource not found");
        }
      }

      const schedule = {
        id: operation.generateId("sch"),
        tenantId,
        ...definition,
        createdAt: operation.now,
        updatedAt: operation.now,
      };
      const result = await context.adapter.execute(
        {
          type: "schedule.upsert",
          tenantId,
          schedule,
          expectedVersion: 0,
          ...(input.isDefault === true
            ? { defaultForResourceId: input.resourceId!, resourceUpdatedAt: operation.now }
            : {}),
        },
        adapterOptions,
      );

      assertCommandSucceeded(result, schedule.id);

      const stored = await context.adapter.read.schedules.get(
        { tenantId, id: schedule.id },
        adapterOptions,
      );
      return configurationResult(stored, 1, () => scheduleSnapshot({ ...schedule, version: 1 }));
    },
    get: async (input, options) => {
      input = snapshotInput(input);
      assertIdentifier(input.id, ["id"]);
      return getSchedule(input.id, validateOperationOptions(context, options));
    },
    update: async (input, options) => updateSchedule(context, tenantId, input, options),
    list: async (input = {}, options) => {
      input = snapshotInput(input);
      const pagination = validatePagination(input);
      if (input.resourceId !== undefined) {
        assertIdentifier(input.resourceId, ["resourceId"]);
      }
      if (input.shared !== undefined) {
        assertBoolean(input.shared, ["shared"]);
      }

      return context.adapter.read.schedules.list(
        {
          tenantId,
          ...pagination,
          ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
          ...(input.shared === undefined ? {} : { shared: input.shared }),
        },
        validateOperationOptions(context, options),
      );
    },
  };
}
