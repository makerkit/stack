/** Format ceilings. Tightening a deployment policy never changes stored definition parsing. */
export interface FormsLimits {
  readonly steps: number;
  /** Total top-level fields, and the width of each repeat group. */
  readonly fields: number;
  readonly outcomes: number;
  readonly branchesPerStep: number;
  readonly choiceOptions: number;
  readonly repeatItems: number;
  readonly repeatDepth: number;
  readonly answerSlots: number;
  readonly formulaDepth: number;
  readonly formulaNodes: number;
  readonly conditionDepth: number;
  readonly conditionNodes: number;
}

export const FORMS_LIMITS = Object.freeze({
  steps: 100,
  fields: 100,
  outcomes: 32,
  branchesPerStep: 10,
  choiceOptions: 50,
  repeatItems: 50,
  repeatDepth: 3,
  answerSlots: 500,
  formulaDepth: 8,
  formulaNodes: 31,
  conditionDepth: 6,
  conditionNodes: 31,
} as const satisfies FormsLimits);

export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

/** Invalid deployment configuration, independent of a particular definition. */
export class InvalidFormsLimitError extends TypeError {
  readonly resource: keyof FormsLimits | "maxBodyBytes" | "unknown";
  readonly code = "INVALID_FORMS_LIMIT";

  constructor(resource: keyof FormsLimits | "maxBodyBytes" | "unknown") {
    super("Forms limits must be positive integers within the supported range.");
    this.resource = resource;

    this.name = "InvalidFormsLimitError";
  }
}

export function checkBodyLimit(maxBodyBytes: number): void {
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new InvalidFormsLimitError("maxBodyBytes");
  }
}

export function createFormsLimits(overrides: Partial<FormsLimits> = {}): FormsLimits {
  const limits: Record<keyof FormsLimits, number> = { ...FORMS_LIMITS };
  for (const [key, value] of Object.entries(overrides)) {
    const resource = key as keyof FormsLimits;
    if (
      !Object.hasOwn(limits, resource) ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > FORMS_LIMITS[resource]
    ) {
      throw new InvalidFormsLimitError(Object.hasOwn(limits, resource) ? resource : "unknown");
    }
    limits[resource] = value;
  }
  return Object.freeze(limits);
}
