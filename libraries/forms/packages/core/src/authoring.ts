import type { ContextValues } from "./context.ts";
import type { CustomAnswer, CustomFields } from "./custom.ts";
import { validateDefinition } from "./definition.ts";
import type { Definition, FlowDefinition, FlowField } from "./definition.ts";
import type { Answers, AnswerValue, FlatDefinition, Issue } from "./fields.ts";

export class InvalidFormDefinitionError extends Error {
  readonly issues: readonly Issue[];

  constructor(issues: readonly Issue[]) {
    super("The authored form definition is invalid.");
    this.issues = issues;

    this.name = "InvalidFormDefinitionError";
  }
}

// Definitions nest steps, fields, repeat children and conditions a few levels deep; the
// cap keeps the type checker away from its recursion limit on unusual inputs.
type MaxDepth = 12;

/**
 * References in conditions, layout nodes and formulas. A custom field owns its config.
 */
type ReferencesIn<Value, Depth extends readonly unknown[] = []> = Depth["length"] extends MaxDepth
  ? never
  : Value extends readonly (infer Item)[]
    ? ReferencesIn<Item, [...Depth, unknown]>
    : Value extends object
      ? | (Value extends { readonly field: string } ? Value : never)
        | {
            [Name in keyof Value]: Name extends "config"
              ? never
              : ReferencesIn<Value[Name], [...Depth, unknown]>;
          }[keyof Value]
      : never;

/** The IDs of `Fields` and, for repeat fields, of their children at any depth. */
type FieldIdsIn<Fields, Depth extends readonly unknown[] = []> = Depth["length"] extends MaxDepth
  ? never
  : Fields extends readonly (infer Field)[]
    ? FieldIdOf<Field, Depth>
    : never;

type FieldIdOf<Field, Depth extends readonly unknown[]> = Field extends {
  readonly id: infer Id extends string;
}
  ? | Id
    | (Field extends { readonly type: "repeat"; readonly fields: infer Children }
        ? FieldIdsIn<Children, [...Depth, unknown]>
        : never)
  : never;

/** Field IDs a reference may name: never step, option, outcome or score IDs. */
type FieldIds<Form> = Form extends { readonly steps: readonly (infer Step)[] }
  ? Step extends { readonly fields: infer Fields }
    ? FieldIdsIn<Fields>
    : never
  : Form extends { readonly fields: infer Fields }
    ? FieldIdsIn<Fields>
    : never;

type ContextIds<Form> = Form extends { readonly context: infer Fields }
  ? FieldIdsIn<Fields>
  : never;

/** Check references individually so a widened reference cannot hide another. */
type UnresolvedReference<Reference, Local, Context = never> = Reference extends {
  readonly field: infer Name extends string;
}
  ? Exclude<Name, Reference extends { readonly source: "context" } ? Context : Local>
  : never;

type ScoreIds<Scores> = Scores extends readonly (infer Score)[]
  ? Score extends { readonly id: infer Id extends string }
    ? Id
    : never
  : never;

// A tuple preserves authored order. A dynamic list still needs runtime validation.
type UnknownScoreReference<Scores, Available, Context> = Scores extends readonly [
  infer Head,
  ...infer Rest,
]
  ? | UnresolvedReference<ReferencesIn<Head>, Available, Context>
    | UnknownScoreReference<Rest, Available | ScoreIds<[Head]>, Context>
  : UnresolvedReference<ReferencesIn<Scores>, Available | ScoreIds<Scores>, Context>;

type ScoresOf<Form> = Form extends { readonly privateScores: infer Scores } ? Scores : never;

/**
 * IDs that do not resolve in their reference scope. Context references use context
 * fields. Score formulas can use answer fields and earlier scores in a literal tuple.
 * Private outcome rules can reference only scores. Returns `never` when all references resolve.
 *
 * A reference typed as plain `string` cannot be proven to resolve, so it is reported as
 * `string` while the definition's field IDs are literals. A definition whose IDs are
 * themselves widened to `string` is not checked statically; `defineForm` still validates
 * it at runtime.
 */
export type UnknownFieldReference<Form> =
  | UnresolvedReference<
      ReferencesIn<Omit<Form, "privateScores" | "privateOutcomeRules">>,
      FieldIds<Form>,
      ContextIds<Form>
    >
  | UnknownScoreReference<ScoresOf<Form>, FieldIds<Form>, ContextIds<Form>>
  | (Form extends { readonly privateOutcomeRules: infer Rules }
      ? UnresolvedReference<ReferencesIn<Rules>, ScoreIds<ScoresOf<Form>>>
      : never);

type FieldReferenceCheck<Form> = [UnknownFieldReference<Form>] extends [never]
  ? unknown
  : { readonly unknownFieldReference: UnknownFieldReference<Form> };

/**
 * Validate an authored form while preserving its literal IDs and options for TypeScript.
 * A condition, layout node or formula that references an unknown field fails to compile,
 * naming the reference in `unknownFieldReference`, and fails at runtime too.
 */
export function defineForm<const Form extends Definition>(
  definition: Form & FieldReferenceCheck<Form>,
  customFields?: CustomFields,
): Form {
  const checked = validateDefinition(definition, customFields);
  if (!checked.ok) throw new InvalidFormDefinitionError(checked.issues);

  return definition;
}

export type FormFields<Form extends Definition> = Form extends FlatDefinition
  ? Form["fields"][number]
  : Form extends FlowDefinition
    ? Form["steps"][number]["fields"][number]
    : never;

type WritableField<Fields extends FlowField> = Exclude<
  Fields,
  { readonly type: "calculated" | "calculated_decimal" }
>;

export type WritableFieldIdFor<Form extends Definition> = WritableField<FormFields<Form>>["id"];

type ScalarValues = {
  text: string;
  lookup: string;
  multi_lookup: readonly string[];
  date: string;
  time: string;
  email: string;
  url: string;
  decimal: string;
  number: number;
  rating: number;
  boolean: boolean;
  custom: CustomAnswer;
  attachment: readonly `file_${string}`[];
};

type CustomValue<Field> = Field extends {
  readonly extension: "ranking";
  readonly version: 1;
  readonly config: { readonly options: readonly { readonly id: infer Option extends string }[] };
}
  ? { readonly type: "custom"; readonly value: readonly Option[] }
  : Field extends {
        readonly extension: "matrix";
        readonly version: 1;
        readonly config: {
          readonly rows: readonly { readonly id: infer Row extends string }[];
          readonly columns: readonly { readonly id: infer Column extends string }[];
        };
      }
    ? { readonly type: "custom"; readonly value: { readonly [K in Row]?: Column } }
    : CustomAnswer;

type FieldValue<Field extends FlowField> = Field extends {
  readonly type: "custom";
  readonly projection: infer Kind extends "number" | "text" | "boolean";
}
  ? { readonly type: "custom"; readonly value: ScalarValues[Kind] }
  : Field extends { readonly type: "custom" }
    ? CustomValue<Field>
    : Field extends { readonly type: keyof ScalarValues }
      ? ScalarValues[Field["type"]]
      : Field extends {
            readonly type: "repeat";
            readonly fields: readonly (infer Child extends FlowField)[];
          }
        ? readonly { readonly id: string; readonly values: AnswerMap<WritableField<Child>> }[]
        : Field extends {
              readonly type: "choice" | "multi_choice";
              readonly options: readonly { readonly id: infer Id extends string }[];
            }
          ? Field["type"] extends "choice"
            ? Id
            : readonly Id[]
          : never;

type EmptyAnswers = Readonly<Record<string, never>>;

type AnswerMap<Fields extends FlowField, Fallback = Answers> = [Fields] extends [never]
  ? EmptyAnswers
  : string extends Fields["id"]
    ? Fallback
    : { readonly [Field in Fields as Field["id"]]?: FieldValue<Field> };

/** Writable respondent answers, with presence validated against the active route at runtime. */
export type AnswersFor<Form extends Definition> = AnswerMap<WritableField<FormFields<Form>>>;

/** Start context accepted for a code-authored definition. */
export type ContextFor<Form extends Definition> = Form extends FlowDefinition
  ? "context" extends keyof Form
    ? AnswerMap<NonNullable<Form["context"]>[number], ContextValues>
    : EmptyAnswers
  : EmptyAnswers;

/**
 * The value `setAnswer(id, value)` accepts for one writable field of a code-authored
 * definition: a choice's option IDs, a number for `number`, and so on. Falls back to any
 * answer value when the definition is not a literal type.
 */
export type AnswerFor<
  Form extends Definition,
  Id extends WritableFieldIdFor<Form>,
> = Id extends keyof AnswersFor<Form> ? Exclude<AnswersFor<Form>[Id], undefined> : AnswerValue;
