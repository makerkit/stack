import * as fc from "fast-check";

/** UTC plus the ten difficult zones shared by scheduling property tests (AGENTS §4). */
export const scheduleZones = [
  "UTC",
  "Asia/Kolkata",
  "Asia/Kathmandu",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "Pacific/Apia",
  "America/Santiago",
  "America/Sao_Paulo",
  "Europe/London",
  "America/New_York",
  "Australia/Sydney",
] as const;

/** Uniform selection of UTC or one of the shared difficult IANA zones. */
export const zone = fc.constantFrom(...scheduleZones);
