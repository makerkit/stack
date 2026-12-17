import type { AnswerValue } from "@makerkit/forms";
import type { DraftFieldConflict, RebaseChoice } from "@makerkit/forms-client";

export function chooseResolutions(
  conflicts: readonly DraftFieldConflict[],
  labelFor: (id: string) => string,
): Promise<Readonly<Record<string, RebaseChoice>> | null> {
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-labelledby", "conflict-title");
  const form = document.createElement("form");
  form.method = "dialog";

  const title = document.createElement("h2");
  title.id = "conflict-title";
  title.textContent = "Choose which edits to keep";
  form.append(title);

  for (const field of conflicts) {
    const group = document.createElement("fieldset");
    const title = document.createElement("legend");
    title.textContent = labelFor(field.fieldId);
    group.append(title);
    for (const [choice, label, value] of [
      ["keep-local", "Keep my edit", field.local],
      ["take-server", "Use saved answer", field.server],
    ] as const) {
      const option = document.createElement("label");
      option.className = "conflict-option";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = field.fieldId;
      input.value = choice;
      input.required = true;

      const answer = document.createElement("span");
      answer.textContent = describeAnswer(value);
      option.append(input, label, answer);
      group.append(option);
    }
    form.append(group);
  }

  const actions = document.createElement("div");
  actions.className = "actions";
  const cancel = document.createElement("button");
  cancel.type = "submit";
  cancel.value = "cancel";
  cancel.formNoValidate = true;
  cancel.className = "secondary";
  cancel.textContent = "Cancel";
  const apply = document.createElement("button");
  apply.type = "submit";
  apply.value = "apply";
  apply.textContent = "Apply choices";
  actions.append(cancel, apply);
  form.append(actions);
  dialog.append(form);
  document.body.append(dialog);

  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        const choices = new Map<string, RebaseChoice>();
        if (dialog.returnValue === "apply") {
          for (const [key, choice] of new FormData(form)) {
            if (choice === "keep-local" || choice === "take-server") choices.set(key, choice);
          }
        }
        dialog.remove();
        const complete = choices.size === conflicts.length;
        resolve(complete ? Object.fromEntries(choices) : null);
      },
      { once: true },
    );
    dialog.showModal();
  });
}

function describeAnswer(value: AnswerValue | undefined): string {
  if (value === undefined) return "Cleared";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}
