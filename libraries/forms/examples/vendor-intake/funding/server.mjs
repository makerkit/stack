import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createForms, FormsError } from "@makerkit/forms";
import { drizzleFormsStore } from "@makerkit/forms-drizzle";
import { formsMigrations } from "@makerkit/forms-postgres";
import { migrate as migrateSchema } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { fundingDefinition } from "./definition.ts";

const tenant = "northbank-campus";
const applicant = "staff-member";
const stages = [
  { name: "supervisor", label: "Supervisor" },
  { name: "department", label: "Department" },
  { name: "finance", label: "Finance" },
];

async function loadApprovals() {
  const directory = process.env.FUNDING_APPROVALS_PACKAGE;
  if (!directory) {
    throw new Error("Set FUNDING_APPROVALS_PACKAGE to the built Approvals package directory.");
  }

  const require = createRequire(resolve(directory, "package.json"));
  const entry = require.resolve("@makerkit/approvals");
  const adapter = require.resolve("@makerkit/approvals/drizzle");
  const [sdk, store, migration] = await Promise.all([
    import(pathToFileURL(entry).href),
    import(pathToFileURL(adapter).href),
    readFile(resolve(directory, "migrations/0001_approvals.sql"), "utf8"),
  ]);
  return { ...sdk, ...store, migration };
}

async function migrate(pool, db, approvalsMigration) {
  await migrateSchema({ executor: fromPg(pool), migrations: formsMigrations("text") });
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(622163)`);
    const result = await tx.execute(sql`
      select to_regclass('makerkit_approvals.approval') as approvals
    `);
    if (!result.rows[0].approvals) await tx.execute(sql.raw(approvalsMigration));
    await tx.execute(sql`
      create table if not exists funding_request (
        tenant_id text not null,
        submission_id uuid not null,
        approval_id uuid not null,
        stage integer not null check (stage between 0 and 2),
        status text not null check (status in ('pending', 'approved', 'rejected')),
        created_at timestamptz not null default now(),
        primary key (tenant_id, submission_id)
      )
    `);
  });
}

function makeServices(db, approvals) {
  const definitions = Object.fromEntries(
    stages.map(({ name }) => [
      name,
      {
        subjectType: "funding_request",
        decisions: ["approved", "rejected"],
        repeat: "once",
        isEligibleApprover: ({ userId }) => userId === name,
      },
    ]),
  );

  return {
    forms: createForms({
      store: drizzleFormsStore(db, { tenantIdType: "text" }),
      receiptSecret: "northbank-funding-example-secret",
    }).forTenant(tenant),
    approvals: approvals
      .createApprovals({
        store: approvals.drizzleApprovalStore(db),
        definitions,
      })
      .forTenant(tenant),
  };
}

async function publishInitialForm(forms) {
  if (await forms.getPublishedForm("funding")) return;
  const editable = await forms.createForm({ key: "funding", definition: fundingDefinition });
  await forms.publish({ form: editable });
}

async function submit(db, services, command) {
  return db.transaction(async (tx) => {
    const forms = services.forms.inTransaction(tx);
    const collector = forms.forCollector(applicant);
    const receipt = await collector.submit(command);
    if (receipt.status !== "finalized" || receipt.replayed) return receipt;

    const id = receipt.submission.id;
    const approval = await openStage(services.approvals.inTransaction(tx), id, 0);
    await tx.execute(sql`
      insert into funding_request (tenant_id, submission_id, approval_id, stage, status)
      values (${tenant}, ${id}, ${approval.id}, 0, 'pending')
    `);
    return receipt;
  });
}

function openStage(approvals, id, index) {
  const stage = stages[index];
  return approvals.request({
    type: stage.name,
    subjectId: id,
    actorId: applicant,
    assigneeId: stage.name,
  });
}

async function decide(db, services, id, actor, decision) {
  return db.transaction(async (tx) => {
    const locked = await tx.execute(sql`
      select stage, status, approval_id
      from funding_request
      where tenant_id = ${tenant} and submission_id = ${id}
      for update
    `);
    const request = locked.rows[0];
    if (!request || request.status !== "pending" || stages[request.stage].name !== actor) {
      throw new APIError(409, "This request is no longer waiting for your decision.");
    }

    const approvals = services.approvals.inTransaction(tx);
    await approvals.decide({
      type: actor,
      subjectId: id,
      approvalId: request.approval_id,
      actorId: actor,
      decision,
    });

    const hasNext = decision === "approved" && request.stage < stages.length - 1;
    const nextStage = hasNext ? request.stage + 1 : request.stage;
    const status = hasNext ? "pending" : decision;
    const next = hasNext ? await openStage(approvals, id, nextStage) : null;
    await tx.execute(sql`
      update funding_request
      set stage = ${nextStage}, status = ${status}, approval_id = ${next?.id ?? request.approval_id}
      where tenant_id = ${tenant} and submission_id = ${id}
    `);
    return { status, stage: nextStage };
  });
}

async function listRequests(db, services, actor) {
  const actorStage = stages.findIndex(({ name }) => name === actor);
  const records = await db.execute(sql`
    select submission_id, stage, status
    from funding_request
    where tenant_id = ${tenant}
      and (${actorStage} = -1 or (stage = ${actorStage} and status = 'pending'))
    order by created_at desc, submission_id
    limit 30
  `);

  const result = [];
  for (const row of records.rows) {
    const stage = stages[row.stage];
    const id = row.submission_id;
    const submission = await services.forms.getSubmissionForReview(id);
    if (!submission) continue;

    const reviews = await Promise.all(
      stages.map(async ({ name, label }) => {
        const { items } = await services.approvals.listForSubject({ type: name, subjectId: id });
        const review = items[0];
        return { label, status: review?.decision ?? review?.status ?? "waiting" };
      }),
    );
    result.push({
      id,
      reviews,
      status: row.status,
      stage: stage.label,
      title: submission.answers.title,
      format: submission.answers.format,
      destination: submission.answers.destination,
      startDate: submission.answers.startDate,
      expenses: submission.answers.expenses,
      justification: submission.answers.justification,
      total: submission.answers.total,
      revisionId: submission.form.revisionId,
    });
  }
  return result;
}

class APIError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 32768) throw new APIError(413, "The request is too large.");
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new APIError(400, "This request needs a JSON body.");
  }
}

function send(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

async function serve(db, services, request, response) {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  const actor = request.headers["x-funding-demo-actor"] ?? applicant;
  const collector = services.forms.forCollector(applicant);

  if (actor !== applicant && !stages.some(({ name }) => name === actor)) {
    throw new APIError(403, "Choose a known demo role.");
  }
  if (request.method === "GET" && path === "/api/funding/requests") {
    return send(response, 200, await listRequests(db, services, actor));
  }
  const target = /^\/api\/funding\/decide\/([a-f\d-]{36})$/.exec(path);
  if (request.method === "POST" && target) {
    const input = await readBody(request);
    if (input?.decision !== "approved" && input?.decision !== "rejected") {
      throw new APIError(400, "Choose Approve or Reject.");
    }
    return send(response, 200, await decide(db, services, target[1], actor, input.decision));
  }

  if (actor !== applicant)
    throw new APIError(403, "Switch to the applicant role to edit a request.");
  if (request.method === "GET" && path === "/api/funding/form") {
    return send(response, 200, await services.forms.getPublishedForm("funding"));
  }
  const draft = /^\/api\/funding\/draft\/([a-f\d-]{36})$/.exec(path);
  if (request.method === "GET" && draft) {
    const view = await collector.getSubmissionView(draft[1]);
    if (!view) throw new APIError(404, "Draft not found.");
    return send(response, 200, view);
  }
  if (request.method === "POST" && path === "/api/funding/preview") {
    const progress = await collector.previewProgress(await readBody(request));
    return send(response, 200, { kind: "ready", progress });
  }
  if (request.method === "POST" && path === "/api/funding/submit") {
    const command = await readBody(request);
    if (command?.amendsSubmissionId !== undefined) throw new APIError(400, "Start a new request.");
    const receipt = await submit(db, services, command);
    return send(response, 200, { kind: "committed", receipt });
  }
  return send(response, 404, { error: "This page was not found." });
}

export function fundingApi() {
  return {
    name: "funding-desk-api",
    async configureServer(server) {
      const connectionString = process.env.FUNDING_DATABASE_URL;
      if (!connectionString) throw new Error("Set FUNDING_DATABASE_URL to a disposable database.");
      const sdk = await loadApprovals();
      const pool = new Pool({ connectionString });
      try {
        const db = drizzle(pool);
        await migrate(pool, db, sdk.migration);
        const services = makeServices(db, sdk);
        await publishInitialForm(services.forms);
        server.httpServer?.once("close", () => void pool.end());
        server.middlewares.use((request, response, next) => {
          if (!request.url?.startsWith("/api/funding/")) return next();

          void serve(db, services, request, response).catch((error) => {
            if (error instanceof APIError)
              return send(response, error.status, { error: error.message });
            if (error instanceof FormsError) {
              return send(response, 400, {
                kind: "rejected",
                problem: { code: error.code, issues: error.issues },
              });
            }
            console.error(error);
            return send(response, 500, { error: "The request could not be completed." });
          });
        });
      } catch (error) {
        await pool.end();
        throw error;
      }
    },
  };
}
