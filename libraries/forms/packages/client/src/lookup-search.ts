import { isLookupId } from "@makerkit/forms-core";
import type { ChoiceOption, LookupSource } from "@makerkit/forms";

export interface LookupSearchRequest {
  readonly source: LookupSource;
  readonly query: string;
  readonly cursor?: string;
}

export interface LookupSearchPage {
  readonly options: readonly ChoiceOption[];
  readonly nextCursor?: string;
}

export type LookupSearchLoader = (
  request: LookupSearchRequest & { readonly signal: AbortSignal },
) => Promise<LookupSearchPage>;

export type LookupSearchResult =
  | { readonly kind: "ready"; readonly page: LookupSearchPage }
  | { readonly kind: "obsolete" }
  | { readonly kind: "unavailable" };

export interface LookupSearch {
  search(request: LookupSearchRequest): Promise<LookupSearchResult>;
  cancel(): void;
}

function isOption(value: unknown): value is ChoiceOption {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    isLookupId(value.id) &&
    "label" in value &&
    typeof value.label === "string"
  );
}

export function isPage(value: unknown): value is LookupSearchPage {
  if (typeof value !== "object" || value === null || !("options" in value)) return false;
  if (!Array.isArray(value.options) || ![...value.options].every(isOption)) return false;
  return (
    !("nextCursor" in value) ||
    value.nextCursor === undefined ||
    typeof value.nextCursor === "string"
  );
}

/** Run one in-flight search per picker, including when its loader ignores cancellation. */
export function createLookupSearch(load: LookupSearchLoader): LookupSearch {
  let active: AbortController | undefined;

  function cancel(): void {
    const previous = active;
    active = undefined;
    previous?.abort();
  }

  async function search(request: LookupSearchRequest): Promise<LookupSearchResult> {
    const previous = active;
    const controller = new AbortController();
    active = controller;
    previous?.abort();
    const { signal } = controller;
    if (signal.aborted) return { kind: "obsolete" };
    let finishCanceled!: () => void;
    const canceled = new Promise<LookupSearchResult>((resolve) => {
      finishCanceled = () => resolve({ kind: "obsolete" });
    });
    signal.addEventListener("abort", finishCanceled, { once: true });

    async function read(): Promise<LookupSearchResult> {
      const page = await load({ ...request, signal });
      if (!isPage(page)) return { kind: "unavailable" };
      return { kind: "ready", page };
    }

    try {
      const result = await Promise.race([read(), canceled]);
      return signal.aborted ? { kind: "obsolete" } : result;
    } catch {
      return signal.aborted ? { kind: "obsolete" } : { kind: "unavailable" };
    } finally {
      signal.removeEventListener("abort", finishCanceled);
      if (active === controller) active = undefined;
    }
  }

  return { search, cancel };
}
