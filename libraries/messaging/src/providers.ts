import { PermanentFailure, validateId } from "@makerkit/stack-kit";
import { submissionDeadline } from "./deadline.ts";
import { MessagingError } from "./errors.ts";
import type { MessageDelivery, MessageSender } from "./index.ts";

type Prepare<T> = (delivery: MessageDelivery, signal: AbortSignal) => T | Promise<T>;

export type TwilioMessage = {
  readonly accountSid: string;
  readonly authToken: string;
  readonly from: string;
  readonly to: string;
} & (
  | { readonly body: string; readonly contentSid?: never; readonly contentVariables?: never }
  | {
      readonly contentSid: string;
      readonly contentVariables?: Readonly<Record<string, string>>;
      readonly body?: never;
    }
);

export interface ResendEmail {
  readonly apiKey: string;
  /** Stable ID for this Resend account. */
  readonly mailbox: string;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

function requireText(...fields: string[]) {
  if (fields.some((value) => typeof value !== "string" || value.trim().length === 0))
    throw new PermanentFailure();
}

// Keep all provider I/O inside the ambiguity boundary. Even a custom fetch
// implementation throwing a retry marker cannot establish non-submission.
async function submit(
  url: string,
  request: RequestInit,
  field: "sid" | "id",
  deadline: number,
): Promise<string> {
  if (performance.now() >= deadline || request.signal?.aborted)
    throw new MessagingError("PROVIDER_UNKNOWN", "The submission window closed.");
  try {
    const response = await fetch(url, { ...request, method: "POST", redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
    } else {
      const data: unknown = await response.json();
      const id = data && typeof data === "object" ? (data as Record<string, unknown>)[field] : null;
      if (typeof id === "string" && id.trim() && validateId(id) === null) return id;
    }
  } catch {
    // Never propagate provider data or retry markers from a transport.
  }
  throw new MessagingError("PROVIDER_UNKNOWN", "Provider acceptance could not be confirmed.");
}

/** Send one SMS or WhatsApp message via Twilio. Resolve credentials per delivery. */
export function twilioSender(prepare: Prepare<TwilioMessage>): MessageSender {
  return async (delivery, signal) => {
    const deadline = submissionDeadline(signal);
    const message = await prepare(delivery, signal);
    const { accountSid, authToken, from, to } = message;
    requireText(accountSid, authToken, from, to);
    if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) throw new PermanentFailure();
    const body = new URLSearchParams({ From: from, To: to });
    if (message.contentSid !== undefined) {
      if (message.body !== undefined || !/^HX[0-9a-f]{32}$/i.test(message.contentSid))
        throw new PermanentFailure();
      body.set("ContentSid", message.contentSid);
      if (message.contentVariables !== undefined)
        body.set("ContentVariables", JSON.stringify(message.contentVariables));
    } else {
      requireText(message.body);
      body.set("Body", message.body);
    }
    const authorization = `Basic ${btoa(accountSid + ":" + authToken)}`;
    const providerId = await submit(
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
      { body, headers: { Authorization: authorization }, signal },
      "sid",
      deadline,
    );
    return { reference: { mailbox: `twilio/${accountSid}`, providerId } };
  };
}

/** Send one transactional email via Resend with the channel's stable key. */
export function resendSender(prepare: Prepare<ResendEmail>): MessageSender {
  return async (delivery, signal) => {
    const deadline = submissionDeadline(signal);
    const { apiKey, mailbox, from, to, subject, text, html } = await prepare(delivery, signal);
    requireText(apiKey, mailbox, from, to, subject, text);
    if (validateId(mailbox) !== null || (html !== undefined && typeof html !== "string"))
      throw new PermanentFailure();
    const body = JSON.stringify({ from, to, subject, text, html });
    const providerId = await submit(
      "https://api.resend.com/emails",
      {
        body,
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": delivery.idempotencyKey,
        },
      },
      "id",
      deadline,
    );
    return { reference: { mailbox, providerId } };
  };
}
