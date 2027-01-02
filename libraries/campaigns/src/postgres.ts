import { defineMigrations, type TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { initialMigration, workerMigration } from "./migration.ts";
import { database } from "./store.ts";
import { client, type CampaignClient } from "./lifecycle.ts";
import type { CampaignStoreOptions } from "./revision.ts";

export type {
  CampaignRevision,
  CampaignReview,
  CampaignContent,
  CampaignRecord,
  CampaignProgress,
  CampaignRecipient,
  CampaignStoreOptions,
} from "./revision.ts";
export type { CampaignClient } from "./lifecycle.ts";
export const defaultSchema = "campaigns";
export const migrations = defineMigrations({
  namespace: "campaigns",
  defaultSchema,
  migrations: [initialMigration, workerMigration],
});

/** Review and manage schedules. Use campaignMessaging for the dispatch worker and its client. */
export function postgresCampaigns(
  executor: TransactionalSqlExecutor,
  options: CampaignStoreOptions = {},
): { forTenant(tenantId: string): CampaignClient } {
  const db = database(executor, options);
  return { forTenant: (tenantId) => client(db, tenantId) };
}
