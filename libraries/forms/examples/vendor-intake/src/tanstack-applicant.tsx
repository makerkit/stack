import { useForm } from "@tanstack/react-form";
import { createContext, useContext, useLayoutEffect } from "react";
import type { Answers, AnswerValue } from "@makerkit/forms";
import { ApplicantFields, useWidgetHydration } from "./applicant.tsx";
import type { ApplicantProps, ControlProps, FieldBinding, RepeatBinding } from "./applicant.tsx";
import { asItems } from "./fields.ts";

type FormValues = Record<string, unknown>;
type ExternalValidation = () => { fields: Record<string, string> } | undefined;

function useApplicantForm(initial: Answers, submit: () => Promise<void>) {
  return useForm<
    FormValues,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    ExternalValidation,
    never
  >({ defaultValues: initial, onSubmit: submit });
}

const Context = createContext<ReturnType<typeof useApplicantForm> | null>(null);

function useApplicantStore() {
  const form = useContext(Context);
  if (!form) throw new Error("Missing the TanStack Form provider.");
  return form;
}

function Field({ name, children }: ControlProps<FieldBinding>) {
  const form = useApplicantStore();
  return (
    <form.Field name={name}>
      {(field) =>
        children({
          value: field.state.value as AnswerValue | undefined,
          message: field.state.meta.errors.join(" ") || undefined,
          blur: field.handleBlur,
          change(value) {
            field.handleChange(value);
            field.setMeta((previous) => ({
              ...previous,
              errorMap: { ...previous.errorMap, onServer: undefined },
            }));
          },
        })
      }
    </form.Field>
  );
}

function Repeat({ name, children }: ControlProps<RepeatBinding>) {
  const form = useApplicantStore();
  return (
    <form.Field name={name} mode="array">
      {(field) =>
        children({
          rows: asItems(field.state.value as AnswerValue | undefined).map(({ id }) => ({
            id,
            key: id,
          })),
          message: field.state.meta.errors.join(" ") || undefined,
          append(item) {
            // Array mode observes structural changes. Read live values so edits to children survive append.
            field.setValue((current: unknown) => [
              ...asItems(current as AnswerValue | undefined),
              item,
            ]);
          },
          remove: field.removeValue,
          move: field.moveValue,
        })
      }
    </form.Field>
  );
}

const controls = { notation: "bracket", Field, Repeat } as const;

export const tanstackBinding = {
  notation: controls.notation,
  Applicant: TanStackApplicant,
};

function TanStackApplicant({ view, callbacks, register }: ApplicantProps) {
  const form = useApplicantForm(view.hydration.answers, callbacks.submit);
  useWidgetHydration(view.hydration, form.reset);

  useLayoutEffect(() => {
    register({
      async submit() {
        form.setErrorMap({ onServer: { fields: {} } });
        await form.handleSubmit();
      },
      setIssues(issues) {
        const fields = Object.fromEntries(issues.map(({ name, message }) => [name, message]));
        form.setErrorMap({ onServer: { fields } });
      },
    });
  }, [form, register]);

  return (
    <Context value={form}>
      <ApplicantFields view={view} callbacks={callbacks} controls={controls} />
    </Context>
  );
}
