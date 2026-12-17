import { useCallback, useLayoutEffect } from "react";
import {
  FormProvider,
  get,
  useController,
  useFieldArray,
  useForm,
  useFormContext,
  useFormState,
} from "react-hook-form";
import type { Control } from "react-hook-form";
import type { Answers, AnswerValue } from "@makerkit/forms";
import { ApplicantFields, useWidgetHydration } from "./applicant.tsx";
import type { ApplicantProps, ControlProps, FieldBinding, RepeatBinding } from "./applicant.tsx";

// Field names come from a published definition. Null represents a cleared control in this binding.
type Values = { answers: Record<string, unknown> };
type RepeatValues = { answers: Record<string, { id: string; values: object }[]> };

// Keep authored fields such as "root" outside RHF's global error namespace.
function answerName(name: string): `answers.${string}` {
  return `answers.${name}`;
}

function Field({ name, children }: ControlProps<FieldBinding>) {
  const { control, clearErrors } = useFormContext<Values>();
  const path = answerName(name);
  const { field, fieldState } = useController({ control, name: path, defaultValue: null });
  return children({
    value: (field.value ?? undefined) as AnswerValue | undefined,
    message: fieldState.error?.message,
    blur: field.onBlur,
    change(value) {
      field.onChange(value ?? null);
      clearErrors(path);
    },
  });
}

function Repeat(props: ControlProps<RepeatBinding>) {
  // The same persisted parent row can acquire a new index after a move.
  return <IndexedRepeat key={props.name} {...props} />;
}

function IndexedRepeat({ name, children }: ControlProps<RepeatBinding>) {
  const { control } = useFormContext<Values>();
  // The renderer only mounts this hook for repeat fields. Give RHF that narrower view.
  const repeatControl = control as unknown as Control<RepeatValues>;
  const { fields, append, remove, move } = useFieldArray({
    control: repeatControl,
    name: answerName(name),
    keyName: "renderKey",
  });
  const { errors } = useFormState({ control, name: answerName(name) });
  const message: unknown = get(errors, `${answerName(name)}.root.message`);

  return children({
    rows: fields.map(({ id, renderKey }) => ({ id, key: renderKey })),
    message: typeof message === "string" ? message : undefined,
    append: (item) => append(item, { shouldFocus: false }),
    remove,
    move,
  });
}

const controls = { notation: "dot", Field, Repeat } as const;

export const hookFormBinding = {
  notation: controls.notation,
  Applicant: HookFormApplicant,
};

function HookFormApplicant({ view, callbacks, register }: ApplicantProps) {
  const form = useForm<Values>({
    defaultValues: { answers: view.hydration.answers },
    shouldFocusError: false,
  });
  const { reset, clearErrors, handleSubmit, setError } = form;
  const resetAnswers = useCallback((answers: Answers) => reset({ answers }), [reset]);
  useWidgetHydration(view.hydration, resetAnswers);

  useLayoutEffect(() => {
    register({
      async submit() {
        // A previous server error on an array can block RHF before the SDK revalidates it.
        clearErrors();
        await handleSubmit(callbacks.submit)();
      },
      setIssues(issues) {
        clearErrors();
        for (const { name, message, repeat } of issues) {
          // The array's own error and its child errors share a branch in RHF's error tree.
          const path = answerName(name);
          setError(repeat ? `${path}.root` : path, { type: "server", message });
        }
      },
    });
  }, [callbacks, clearErrors, handleSubmit, register, setError]);

  return (
    <FormProvider {...form}>
      <ApplicantFields view={view} callbacks={callbacks} controls={controls} />
    </FormProvider>
  );
}
