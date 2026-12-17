export { isLimitsError, LimitsError } from "./errors.ts";
export type { LimitsErrorCode } from "./errors.ts";
export { assertQuantity, remaining, resolveAllowance, tightestCapacity } from "./policy.ts";
export type { Allowance, AllowanceSource, BoundedCapacity, Capacity } from "./policy.ts";
export { admitUsage, applySettlement, recordUsage } from "./accounting.ts";
export { windows } from "./windows.ts";
export type { UsagePeriod, UsageWindow } from "./windows.ts";
export { createLimits } from "./service.ts";
export type {
  Availability,
  LimitsClient,
  LimitsOptions,
  LimitsService,
  MeterClient,
  MeterDefinition,
  MeterDefinitions,
  NoMeters,
  RecordResult,
  ReleaseResult,
  ReserveResult,
  SettleResult,
  SourceContext,
  Sources,
} from "./service.ts";
export type {
  LedgerEntry,
  LedgerKind,
  LedgerReader,
  LedgerState,
  LedgerWriter,
  LimitsStore,
  MeterScope,
} from "./store.ts";
