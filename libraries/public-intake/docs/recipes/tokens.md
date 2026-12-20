# Tokens and sessions

A request token ties a submission to the page your server served it to. This recipe covers what to put in a token, how long it should live, how to rotate secrets, and how to use the token's session for multi-step forms and safe retries.

The examples use these values from your application:

<!-- snippet:preamble -->

```ts
import { createIntakeGuard } from "@makerkit/public-intake";
import type { RateLimitPort, TokenClaims } from "@makerkit/public-intake";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

declare const env: { INTAKE_TOKEN_SECRET: string; INTAKE_TOKEN_SECRET_PREVIOUS?: string };
declare const limiter: RateLimitPort;
declare const db: SqlExecutor;

const guard = createIntakeGuard({
  secrets: [env.INTAKE_TOKEN_SECRET, env.INTAKE_TOKEN_SECRET_PREVIOUS],
  tokenTtlSeconds: 15 * 60,
  limiter,
  ingress: { limit: 60, windowSeconds: 60 },
  log: (event) => console.warn(JSON.stringify(event)),
});

/** An open survey, as your database stores it. */
interface Survey {
  id: string;
  tenantId: string;
  revision: string;
  origins: string[];
}
declare function findOpenSurvey(id: string): Promise<Survey | null>;
```

## What a token binds

| Claim     | Bind it to                                     | A mismatch means                             |
| --------- | ---------------------------------------------- | -------------------------------------------- |
| `tenant`  | the customer that owns the target              | a token from another customer's form         |
| `target`  | the form, page or widget being written         | a token copied from another form             |
| `version` | the target's published revision                | the form changed since the page loaded       |
| `session` | a fresh random id per page load (the default)  | another visitor's token, or a forged session |
| `origin`  | the page's origin, which `issue` reads         | the form was lifted onto another site        |
| `iat`     | set by the guard: when the token was issued    | (used by `spamVerdict`, never compared)      |
| `exp`     | set by the guard: `iat` plus `tokenTtlSeconds` | the page was open too long                   |

On submit, `accept` compares the token's `origin` with the request's, and every claim in `token.expect` with the value you give. Compute `expect` from the target your lookup returned, never from the request body. `tenant`, `target` and `version` are required, so a token can't move between targets or revisions. Custom claims and `session` are checked only when you include them.

Tokens are signed, not encrypted: anyone holding one can decode its claims. Never put personal data, internal flags or anything secret in a claim. The ids you put there should be safe to show the visitor.

## Add your own claims

Extend `TokenClaims` with values your route needs and can't trust from the body, such as the A/B variant the visitor was shown or the locale the form rendered in. Extra claims must be strings, finite numbers, booleans or `null`:

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";
import type { StandardSchemaV1 } from "@standard-schema/spec";

interface SurveyClaims extends TokenClaims {
  readonly variant: "short" | "long";
  readonly locale: string;
}

export async function surveyConfig(request: Request, surveyId: string, clientIp: string | null) {
  const issued = await guard.issue<SurveyClaims, Survey>(request, {
    clientIp,
    target: () => findOpenSurvey(surveyId),
    origins: (survey) => survey.origins,
    claims: (survey) => ({
      tenant: survey.tenantId,
      target: survey.id,
      version: survey.revision,
      variant: Math.random() < 0.5 ? "short" : "long",
      locale: "en",
    }),
  });
  if (isRefusal(issued)) return refusalResponse(issued);
  return Response.json(
    { token: issued.token, variant: issued.claims.variant },
    { headers: issued.headers },
  );
}

type Answers = { token: string; answers: Record<string, string> };
declare const answersSchema: StandardSchemaV1<unknown, Answers>;

/** The variant this server chose when it issued the token; the body can't change it. */
export async function readVariant(request: Request, surveyId: string) {
  const intake = await guard.accept<Answers, SurveyClaims, Survey>(request, {
    clientIp: null,
    target: () => findOpenSurvey(surveyId),
    origins: (survey) => survey.origins,
    schema: answersSchema,
    token: {
      from: (body) => body.token,
      expect: (survey) => ({
        tenant: survey.tenantId,
        target: survey.id,
        version: survey.revision,
      }),
    },
  });
  return isRefusal(intake) ? null : intake.claims.variant;
}
```

Pass the claims type explicitly to `issue`, `accept`, `mintToken` and `verifyToken`: TypeScript can't infer it from the claims alone. With `issue` and `accept`, the target type follows it.

## Choose a lifetime

`tokenTtlSeconds` bounds how long a page can stay open before its next submission is refused, and how long a stolen token stays useful.

| Form                                   | Lifetime   | Reason                                                       |
| -------------------------------------- | ---------- | ------------------------------------------------------------ |
| a short embedded survey                | 15 minutes | most visitors finish within minutes                          |
| a contact form on your own site        | 1 hour     | people draft messages, and the page refreshes the token      |
| a long application form, saved by step | 2–4 hours  | each step submits; refresh the token between steps if needed |

Shorter is safer, but only if the page refreshes the token gracefully.

## Refresh an expired token

An expired token is refused like any other bad token, so the page can't tell why it failed. That's deliberate. Handle every 400 the same way: fetch a fresh token and retry once. If the retry fails too, show a generic error and keep the visitor's answers on screen. The [embedded forms recipe](embedded-forms.md#load-and-submit-from-the-browser) shows the browser code.

A fresh token carries a new `session`. For a multi-step form, send the current session when refreshing, and reissue the token for the same session. Do that only after checking the session belongs to a submission that is still in progress:

```ts
import { isRefusal, refusalResponse } from "@makerkit/public-intake";

declare function sessionIsInProgress(surveyId: string, session: string): Promise<boolean>;

export async function refreshToken(
  request: Request,
  o: { surveyId: string; session: string | null; clientIp: string | null },
): Promise<Response> {
  const keep = o.session !== null && (await sessionIsInProgress(o.surveyId, o.session));
  const issued = await guard.issue(request, {
    clientIp: o.clientIp,
    target: () => findOpenSurvey(o.surveyId),
    origins: (survey) => survey.origins,
    claims: (survey) => ({
      tenant: survey.tenantId,
      target: survey.id,
      version: survey.revision,
      // omitted, the session is a fresh random id
      ...(keep && o.session ? { session: o.session } : {}),
    }),
  });
  if (isRefusal(issued)) return refusalResponse(issued);
  return Response.json({ token: issued.token }, { headers: issued.headers });
}
```

## Rotate secrets

The guard signs with the first secret and verifies with either. Rotate without breaking open forms in four steps:

1. Generate a new secret of at least 32 random bytes, for example with `openssl rand -base64 48`.
2. Deploy with `secrets: [newSecret, oldSecret]`. New tokens use the new secret, and tokens already in browsers still verify.
3. Wait at least `tokenTtlSeconds`, so every token signed with the old secret has expired.
4. Deploy with `secrets: [newSecret]` and delete the old secret.

If a secret leaks, skip the wait: deploy `[newSecret]` alone. Every open form then gets a 400 once, fetches a fresh token and continues.

Watch `token_bad_signature` events during a rotation. A rise after step 4 means some instances still sign with the old secret.

## Multi-step forms

Use the token's `session` as the submission's identity. Each step writes under `(form id, session)`, so a visitor can only ever continue their own submission. Number the steps, and accept a step only if it is newer than the last one saved, so a delayed retry of step 2 can't overwrite step 3:

```sql
CREATE TABLE submission (
  form_id   text    NOT NULL,
  session   text    NOT NULL,
  step_seq  integer NOT NULL,
  answers   jsonb   NOT NULL,
  PRIMARY KEY (form_id, session)
);
```

```ts
/** Saves one step. Returns "saved", or "stale" when a newer step already landed. */
export async function saveStep(o: {
  claims: TokenClaims;
  stepSeq: number;
  answers: Record<string, string>;
}): Promise<{ status: "saved" | "stale" }> {
  const { rows } = await db.query<{ step_seq: number }>(
    `INSERT INTO submission (form_id, session, step_seq, answers)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (form_id, session) DO UPDATE
       SET step_seq = EXCLUDED.step_seq,
           answers  = submission.answers || EXCLUDED.answers
       WHERE submission.step_seq < EXCLUDED.step_seq
     RETURNING step_seq`,
    [o.claims.target, o.claims.session, o.stepSeq, JSON.stringify(o.answers)],
  );
  return { status: rows.length > 0 ? "saved" : "stale" };
}
```

`stepSeq` comes from the body, and that's fine: it can only order the visitor's own steps, because the row is found by the token's session. Answer `"stale"` with the same success response as `"saved"`. The visitor has already moved on.

## Replay and retries

A token can be replayed until it expires. Someone who captures a token can submit with it again, but only to the same form, from the same claimed origin, under the same session. Two things keep that harmless:

- **A limit per session.** A rule in `limits` keyed `session:<claims.session>` caps what one token can do, and refuses while the limiter is down.
- **Idempotent writes.** Writing under `(form id, session)` turns a replayed submission into an update of the same row, not a new one. The step rule above makes replaying an older step a no-op.

The same two properties make retries safe for real visitors: a submission that timed out on the way back can simply be sent again.
