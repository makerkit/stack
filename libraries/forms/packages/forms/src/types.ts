import type {
  Answers,
  AnswersFor,
  AttachmentReference,
  ContextFor,
  WritableFieldIdFor,
  CheckpointAnswers,
  ContextValues,
  Definition,
  Issue,
  LookupReference,
  PrivateScores,
  Progress,
  RepeatItem,
} from "@makerkit/forms-core";

export type Acceptance = "open" | "closing" | "closed";
export interface PublishedRef {
  readonly id: string;
  readonly revisionId: string;
}
export interface DraftRef {
  readonly id: string;
  readonly version: number;
}
export type EditableRef = DraftRef;
export interface PublishedForm {
  readonly ref: PublishedRef;
  readonly definition: Definition;
  readonly acceptance: Acceptance;
}

export interface SubmissionReceiptLookup {
  readonly form: PublishedRef;
  readonly idempotencyKey: string;
}

/**
 * What a receipt lookup answers when the key's write committed and its submission was later
 * erased. The answers are gone: settle the write as erased and never send them again.
 */
export interface ErasedReceipt {
  readonly status: "erased";
}

export interface Receipt {
  readonly submission: DraftRef;
  readonly status: "draft" | "finalized";
  readonly replayed: boolean;
  readonly outcomeId?: string;
  readonly checkpointStepId?: string;
}

export interface SubmissionCheckpoint extends CheckpointAnswers {
  readonly stepId: string;
  readonly submission: DraftRef;
  readonly form: PublishedRef;
  readonly capturedAt: string;
}

type Write = {
  readonly idempotencyKey: string;
  /** Unix milliseconds. An expired command can replay a retained receipt only. */
  readonly requestExpiresAt?: number;
} & (
  | {
      readonly intent: "save";
      readonly checkpointStepId?: string;
      readonly expectedPreviewToken?: never;
      readonly amendsSubmissionId?: string;
    }
  | {
      readonly intent: "finalize";
      readonly checkpointStepId?: never;
      readonly expectedPreviewToken?: string;
      readonly amendsSubmissionId?: string;
    }
);

type ItemChange<Group extends string, Item extends RepeatItem> = [Item] extends [never]
  ? never
  : | { readonly op: "append"; readonly group: Group; readonly item: Item }
    | {
        readonly op: "update";
        readonly group: Group;
        readonly itemId: string;
        readonly set?: Item["values"];
        readonly clear?: readonly Extract<keyof Item["values"], string>[];
        readonly items?: readonly ItemChanges<Item["values"]>[];
      }
    | { readonly op: "remove"; readonly group: Group; readonly itemId: string }
    | { readonly op: "reorder"; readonly group: Group; readonly itemIds: readonly string[] };

type ItemChanges<Values> = {
  [Group in Extract<keyof Values, string>]-?: ItemChange<
    Group,
    Extract<Values[Group], readonly RepeatItem[]>[number]
  >;
}[Extract<keyof Values, string>];

export type RepeatItemChange = ItemChange<string, RepeatItem>;

type DraftChanges = {
  readonly set?: Answers;
  readonly clear?: readonly string[];
  readonly items?: readonly RepeatItemChange[];
};

type NewSubmission = {
  readonly form: PublishedRef;
  readonly answers: Answers;
  readonly submission?: never;
  readonly changes?: never;
  readonly expectedPreviewToken?: never;
};

type DraftSubmission<Changes> = {
  readonly submission: DraftRef;
  readonly changes?: Changes;
  readonly form?: never;
  readonly answers?: never;
};

export type PreviewProgressRequest = NewSubmission | DraftSubmission<DraftChanges>;
export type PreviewFinalizationRequest = DraftSubmission<DraftChanges>;

export type SubmitRequest = Write &
  (NewSubmission | (DraftSubmission<DraftChanges> & { readonly amendsSubmissionId?: never }));

type DraftChangesFor<Form extends Definition> = {
  readonly set?: AnswersFor<Form>;
  readonly clear?: readonly WritableFieldIdFor<Form>[];
  readonly items?: readonly ItemChanges<AnswersFor<Form>>[];
};

/** Preview command shape for a code-authored definition. */
export type PreviewProgressRequestFor<Form extends Definition> =
  | (Omit<NewSubmission, "answers"> & { readonly answers: AnswersFor<Form> })
  | DraftSubmission<DraftChangesFor<Form>>;

/** Submit command shape for a code-authored definition. The published reference is checked at runtime. */
export type SubmitRequestFor<Form extends Definition> = Write &
  (
    | (Omit<NewSubmission, "answers"> & { readonly answers: AnswersFor<Form> })
    | (DraftSubmission<DraftChangesFor<Form>> & { readonly amendsSubmissionId?: never })
  );

export interface StartSubmissionOptionsFor<Form extends Definition> {
  readonly context?: ContextFor<Form>;
}

export interface MigrateDraftInput {
  readonly from: DraftRef;
  readonly form: PublishedRef;
  /** Full replacement answers mapped by the host to the new definition. */
  readonly answers: Answers;
  readonly idempotencyKey: string;
  readonly requestExpiresAt?: number;
}

export interface Submission {
  readonly migratedFromId?: string;
  readonly superseded?: true;
  readonly ref: DraftRef;
  readonly form: PublishedRef;
  readonly status: Receipt["status"];
  readonly answers: Answers;
  /** The finalized predecessor this draft is preparing to amend. */
  readonly amendsSubmissionId?: string;
  readonly outcomeId?: string;
}

export interface SubmissionLineage {
  readonly previousSubmissionId: string | null;
  readonly nextSubmissionId: string | null;
}

export interface SubmissionProgress extends Omit<Progress, "branchTrace" | "checkTrace"> {
  readonly submission: DraftRef;
}

export interface ProgressPreview extends Omit<Progress, "branchTrace" | "checkTrace"> {
  readonly form: PublishedRef;
  readonly submission?: DraftRef;
  readonly canSave: boolean;
  readonly draftIssues: readonly Issue[];
}

export interface FinalizationPreview {
  readonly form: PublishedRef;
  readonly submission: DraftRef;
  readonly answers: Answers;
  readonly token: string;
}

export interface SubmissionView {
  readonly submission: Submission;
  readonly publication: PublishedForm;
  readonly progress: SubmissionProgress;
  readonly hiddenFields: ContextValues;
}

export interface StartSubmissionOptions {
  readonly context?: ContextValues;
}

export interface ReviewSubmission extends Submission {
  readonly privateScores: PrivateScores;
  readonly context?: ContextValues;
}

export type SubmissionVerificationTarget =
  | { readonly intent: "finalize" }
  | { readonly intent: "checkpoint"; readonly stepId: string };

export type AttachmentVerificationTarget = SubmissionVerificationTarget;

interface SubmissionVerificationInput<Tx> {
  readonly tenantId: string;
  readonly collectorId: string;
  readonly tx: Tx;
  readonly submission: DraftRef;
  readonly form: PublishedRef;
  readonly target: SubmissionVerificationTarget;
}

export type AttachmentVerifier<Tx> = (
  this: void,
  input: SubmissionVerificationInput<Tx> & {
    readonly attachments: readonly AttachmentReference[];
  },
) => Promise<void>;

export type LookupVerifier<Tx> = (
  this: void,
  input: SubmissionVerificationInput<Tx> & {
    readonly lookups: readonly LookupReference[];
  },
) => Promise<void>;

export interface AcceptanceInput<Tx> {
  readonly tenantId: string;
  readonly collectorId: string;
  readonly tx: Tx;
  readonly submission: Readonly<Submission>;
  readonly previousSubmission?: Readonly<Submission>;
  readonly privateScores: PrivateScores;
  readonly context: ContextValues;
}

export interface AcceptancePolicy<Tx> extends PolicyRef {
  accept(input: AcceptanceInput<Tx>): Promise<void>;
}

export interface PolicyRef {
  readonly id: string;
  readonly version: number;
}
