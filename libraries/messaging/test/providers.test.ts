import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  ChannelUnavailableError,
  MessageNotSentError,
  type MessageDelivery,
} from "../src/index.ts";
import { resendSender, twilioSender } from "../src/providers.ts";

const delivery: MessageDelivery = {
  tenantId: "a",
  recipientId: "customer",
  id: "msg",
  topic: "test",
  subject: "visit/1",
  channel: "sms",
  payload: {},
  attempt: 3,
  channelAttempt: 1,
  scheduleKey: null,
  version: null,
  expiresAt: null,
  idempotencyKey: "message/msg/channel/2",
};
const sms = {
  accountSid: "AC" + "a".repeat(32),
  authToken: "test",
  from: "+15550100001",
  to: "+15550100002",
  body: "Test + & =",
};
const email = {
  apiKey: "test",
  mailbox: "resend/demo",
  from: "sender@example.com",
  to: "client@example.com",
  subject: "Test",
  text: "Plain text",
};
const signal = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

test("Twilio SMS uses a form body, HTTP basic auth and a provider-account scoped reference", async () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    return Response.json({ sid: "SM1" }, { status: 201 });
  });
  const send = twilioSender(() => sms);
  expect(await send(delivery, signal)).toEqual({
    reference: { mailbox: "twilio/" + sms.accountSid, providerId: "SM1" },
  });
  expect(requests).toHaveLength(1);
  const req = requests[0]!;
  expect(req.url).toEqual(
    `https://api.twilio.com/2010-04-01/Accounts/${sms.accountSid}/Messages.json`,
  );
  expect(req.method).toBe("POST");
  expect(req.redirect).toBe("error");
  expect(req.headers.get("Authorization")).toBe("Basic " + btoa(sms.accountSid + ":test"));
  expect(Object.fromEntries(new URLSearchParams(await req.text()))).toEqual({
    To: sms.to,
    From: sms.from,
    Body: sms.body,
  });
});

test("Twilio WhatsApp templates preserve variable values and do not include an SMS body", async () => {
  const contentSid = "HX" + "a".repeat(32);
  let body: unknown;
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
    if (!(init.body instanceof URLSearchParams)) throw new Error("Expected form data");
    body = Object.fromEntries(init.body);
    return Response.json({ sid: "SM2" });
  });
  const send = twilioSender(async () => ({
    accountSid: sms.accountSid,
    authToken: sms.authToken,
    from: "whatsapp:" + sms.from,
    to: "whatsapp:" + sms.to,
    contentSid,
    contentVariables: { "1": "A & B" },
  }));
  await send(delivery, signal);
  expect(body).toEqual({
    From: "whatsapp:" + sms.from,
    To: "whatsapp:" + sms.to,
    ContentSid: contentSid,
    ContentVariables: '{"1":"A & B"}',
  });
});

test("Resend sends only the prepared fields with the channel key and the caller's abort signal", async () => {
  const requests: Request[] = [];
  let forwarded: unknown;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    forwarded = init.signal;
    requests.push(new Request(url, init));
    return Response.json({ id: "email-id" });
  });
  const send = resendSender(() => email);
  expect(await send(delivery, signal)).toEqual({
    reference: { mailbox: email.mailbox, providerId: "email-id" },
  });
  const request = requests[0]!;
  expect(forwarded).toBe(signal);
  expect(request.url).toBe("https://api.resend.com/emails");
  expect(request.headers.get("Idempotency-Key")).toBe(delivery.idempotencyKey);
  expect(request.headers.get("Authorization")).toBe("Bearer test");
  expect(await request.json()).toEqual({
    from: email.from,
    to: email.to,
    subject: email.subject,
    text: email.text,
  });
});

test.each(["http", "invalid", "missing", "timeout", "fallback_marker", "retry_marker"])(
  "a %s response is ambiguous and cannot leak credentials or authorize a retry",
  async (outcome) => {
    let submits = 0;
    vi.stubGlobal("fetch", async () => {
      submits++;
      switch (outcome) {
        case "http":
          return new Response("private token", { status: 429 });
        case "invalid":
          return new Response("not-json");
        case "missing":
          return Response.json({});
        case "fallback_marker":
          throw new ChannelUnavailableError();
        case "retry_marker":
          throw new MessageNotSentError();
        default:
          throw Error("private timeout");
      }
    });
    for (const sender of [twilioSender(() => sms), resendSender(() => email)]) {
      await expect(sender(delivery, signal)).rejects.toMatchObject({
        name: "MessagingError",
        code: "PROVIDER_UNKNOWN",
        message: "Provider acceptance could not be confirmed.",
      });
    }
    expect(submits).toBe(2);
  },
);

test("aborted preparation and invalid credentials never reach the network", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const timer = new AbortController();
  await expect(
    resendSender(() => {
      timer.abort();
      return email;
    })(delivery, timer.signal),
  ).rejects.toThrow();
  await expect(
    resendSender(() => ({ ...email, mailbox: "a".repeat(256) }))(delivery, signal),
  ).rejects.toMatchObject({ code: "PERMANENT_FAILURE" });
  await expect(
    twilioSender(() => ({ ...sms, accountSid: "invalid/path" }))(delivery, signal),
  ).rejects.toMatchObject({ code: "PERMANENT_FAILURE" });
  expect(fetch).not.toHaveBeenCalled();
});

test("a stalled event loop during preparation cannot start a late provider request", async () => {
  const fetch = vi.fn(async () => Response.json({ id: "accepted", sid: "accepted" }));
  vi.stubGlobal("fetch", fetch);
  let elapsed = 0;
  const timer = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  try {
    for (const sender of [
      twilioSender(() => {
        elapsed += 30000;
        return sms;
      }),
      resendSender(() => {
        elapsed += 30000;
        return email;
      }),
    ]) {
      await expect(sender(delivery, signal)).rejects.toMatchObject({ code: "PROVIDER_UNKNOWN" });
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    timer.mockRestore();
  }
});
