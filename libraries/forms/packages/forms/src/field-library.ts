import { FORMS_LIMITS, isFieldId, isRecord } from "@makerkit/forms-core";
import type {
  ChoiceOption,
  CustomFields,
  Definition,
  Field,
  FlowDefinition,
  FlowField,
  Step,
} from "@makerkit/forms-core";
import { normalizeRows } from "./lookup-snapshots.ts";
import type { LookupRow } from "./lookup-snapshots.ts";
import { FormsError } from "./errors.ts";
import type { FormsSession } from "./store.ts";
import { definitionOf, notFound, unsupportedStoreFeature } from "./validation.ts";

export interface LibraryRef {
  readonly key: string;
  readonly version: number;
}

export type LibraryEntry =
  | { readonly kind: "lookup"; readonly rows: readonly LookupRow[] }
  | { readonly kind: "field"; readonly field: FlowField }
  | { readonly kind: "options"; readonly options: readonly ChoiceOption[] };

export interface LibraryRevision {
  readonly ref: LibraryRef;
  readonly entry: LibraryEntry;
}

type PinnedField = {
  readonly type: "library";
  readonly ref: LibraryRef;
  readonly id?: string;
  readonly label?: string;
};

type BlueprintField<F extends FlowField> =
  | PinnedField
  | (F extends { type: "choice" | "multi_choice" }
      ? Omit<F, "options"> & { readonly options: F["options"] | LibraryRef }
      : F extends { type: "repeat" }
        ? Omit<F, "fields"> & { readonly fields: readonly BlueprintField<FlowField>[] }
        : F);

/** Author-only source. Resolve before creating or editing a form. */
export type FormBlueprint =
  | { readonly formatVersion: 1; readonly fields: readonly BlueprintField<Field>[] }
  | (Omit<FlowDefinition, "steps"> & {
      readonly steps: readonly (Omit<Step, "fields"> & {
        readonly fields: readonly BlueprintField<FlowField>[];
      })[];
    });

export interface FieldLibrary {
  /** Start at expectedVersion zero. Each successful publication advances the version by one. */
  publish(input: {
    readonly key: string;
    readonly expectedVersion: number;
    readonly entry: LibraryEntry;
  }): Promise<LibraryRef>;
  /** Omit version only when browsing for the latest entry. */
  get(input: { readonly key: string; readonly version?: number }): Promise<LibraryRevision | null>;
  list(input?: { readonly after?: string; readonly limit?: number }): Promise<{
    readonly items: readonly LibraryRef[];
    readonly nextAfter: string | null;
  }>;
  /** Expand exact pins into a validated, self-contained snapshot. */
  resolve(blueprint: FormBlueprint): Promise<Definition>;
}

function invalid(): never {
  throw new FormsError("INVALID_REQUEST", "Check the field library key, version and entry.");
}

function checkVersion(value: unknown, minimum: number): asserts value is number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > 2147483647
  )
    invalid();
}

function pin(value: unknown): LibraryRef {
  if (!isRecord(value) || !isFieldId(value.key) || Object.keys(value).length !== 2) invalid();
  checkVersion(value.version, 1);
  return { key: value.key, version: value.version };
}

// Standalone entries cannot depend on fields or context in a particular host form.
function normalizeEntry(entry: LibraryEntry, customFields: CustomFields): LibraryEntry {
  if (!isRecord(entry) || Object.keys(entry).length !== 2) invalid();
  if (entry.kind === "lookup") return { kind: "lookup", rows: normalizeRows(entry.rows) };
  if (entry.kind === "options") {
    const definition = definitionOf({
      formatVersion: 1,
      fields: [{ type: "choice", id: "item", label: "Item", options: entry.options }],
    });
    const choice = definition.formatVersion === 1 && definition.fields[0];
    if (!choice || choice.type !== "choice") invalid();
    return { kind: "options", options: choice.options };
  }
  if (entry.kind !== "field") invalid();
  const definition = definitionOf(
    {
      formatVersion: 2,
      steps: [{ id: "item", fields: [entry.field] }],
    },
    false,
    customFields,
  );
  const field = definition.formatVersion === 2 && definition.steps[0]?.fields[0];
  if (!field) invalid();
  return { kind: "field", field };
}

function expand(
  blueprint: FormBlueprint,
  entries: ReadonlyMap<string, LibraryEntry> | null,
  pins: Map<string, LibraryRef>,
) {
  let count = 0;
  function load(value: unknown) {
    const ref = pin(value);
    const id = ref.key + ":" + ref.version;
    pins.set(id, ref);
    if (!entries) return;
    const entry = entries.get(id);
    if (!entry) notFound();
    return entry;
  }

  function fields(input: unknown, depth: number): unknown[] {
    if (
      !Array.isArray(input) ||
      depth > FORMS_LIMITS.repeatDepth ||
      input.length > FORMS_LIMITS.fields
    )
      invalid();
    return input.map((field: unknown) => {
      if (!isRecord(field) || ++count > FORMS_LIMITS.answerSlots + FORMS_LIMITS.fields) invalid();
      if (field.type === "repeat") return { ...field, fields: fields(field.fields, depth + 1) };
      if (field.type === "library") {
        const { type: _type, ref, ...overrides } = field;
        if (Object.keys(overrides).some((key) => key !== "id" && key !== "label")) invalid();
        const entry = load(ref);
        if (entry && entry.kind !== "field") invalid();
        return { ...entry?.field, ...overrides };
      }
      if (
        (field.type === "choice" || field.type === "multi_choice") &&
        !Array.isArray(field.options)
      ) {
        const entry = load(field.options);
        if (entry && entry.kind !== "options") invalid();
        return { ...field, options: entry?.options };
      }
      return field;
    });
  }

  if (!isRecord(blueprint)) invalid();
  if (blueprint.formatVersion === 1) return { ...blueprint, fields: fields(blueprint.fields, 0) };
  if (!Array.isArray(blueprint.steps) || blueprint.steps.length > FORMS_LIMITS.steps) invalid();
  return {
    ...blueprint,
    steps: blueprint.steps.map((step: unknown) => {
      if (!isRecord(step)) invalid();
      return { ...step, fields: fields(step.fields, 0) };
    }),
  };
}

export function fieldLibrary<Tx>(
  tenantId: string,
  run: <R>(work: (session: FormsSession<Tx>) => Promise<R>, write?: boolean) => Promise<R>,
  customFields: CustomFields,
  enforceLimits: (definition: Definition) => void,
): FieldLibrary {
  return {
    async publish(input) {
      if (!isRecord(input) || !isFieldId(input.key)) invalid();
      checkVersion(input.expectedVersion, 0);
      const ref = { key: input.key, version: input.expectedVersion + 1 };
      checkVersion(ref.version, 1);
      const entry = normalizeEntry(input.entry, customFields);
      return run(async (session) => {
        if (!session.appendLibraryRevision)
          unsupportedStoreFeature("The field library is unavailable.");
        if (!(await session.appendLibraryRevision(tenantId, { ref, entry })))
          throw new FormsError("STALE_REVISION", "Reload the field library before publishing.");
        return ref;
      }, true);
    },
    async get(input) {
      if (!isRecord(input) || !isFieldId(input.key)) invalid();
      const { key, version } = input;
      if (version !== undefined) checkVersion(version, 1);
      return run(async (session) => {
        if (!session.readLibraryRevision)
          unsupportedStoreFeature("The field library is unavailable.");
        return session.readLibraryRevision(tenantId, key, version);
      });
    },
    async list(input = {}) {
      if (!isRecord(input)) invalid();
      const { after, limit = 25 } = input;
      if (
        (after !== undefined && !isFieldId(after)) ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        invalid();
      return run(async (session) => {
        if (!session.listLibraryEntries)
          unsupportedStoreFeature("The field library is unavailable.");
        const rows = await session.listLibraryEntries(tenantId, after ?? null, limit + 1);
        const items = rows.slice(0, limit);
        return { items, nextAfter: rows.length > limit ? items[limit - 1]!.key : null };
      });
    },
    async resolve(blueprint) {
      const pins = new Map<string, LibraryRef>();
      expand(blueprint, null, pins);
      const entries = new Map<string, LibraryEntry>();
      if (pins.size) {
        const rows = await run(async (session) => {
          if (!session.resolveLibraryPins)
            unsupportedStoreFeature("The field library is unavailable.");
          return session.resolveLibraryPins(tenantId, [...pins.values()]);
        });
        for (const { ref, entry } of rows) entries.set(ref.key + ":" + ref.version, entry);
      }
      const definition = definitionOf(expand(blueprint, entries, pins), false, customFields);
      enforceLimits(definition);
      return definition;
    },
  };
}
