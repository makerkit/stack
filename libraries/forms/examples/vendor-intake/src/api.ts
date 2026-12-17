import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import {
  AcceptanceRefused,
  createForms,
  defineForm,
  FormsError,
  isFormsError,
  listAttachmentReferences,
} from "@makerkit/forms";
import type {
  Answers,
  Definition,
  EditableRef,
  FormsClient,
  FormsCollectorClient,
  FormsService,
  FormsTenantClient,
  PreviewFinalizationRequest,
  PreviewProgressRequest,
  PublishedForm,
  PublishDefinitionInput,
  Receipt,
  SubmitRequest,
} from "@makerkit/forms";
import { createSubmitHandler } from "@makerkit/forms/http";
import { migrateForms, postgresFormsStore } from "@makerkit/forms-postgres";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { Pool } from "pg";
import {
  draftPartnerLabels,
  finalizedPartnerLabels,
  installCatalog,
  partnerSource,
  searchPartners,
  verifyPartners,
} from "./catalog.ts";
import {
  decideReview,
  enqueueReview,
  getReviewTask,
  installReviewTables,
  listReviewTasks,
  vendorTenant,
} from "./review-store.ts";

import {
  claimUploads,
  installUploadTables,
  reviewUpload,
  uploadFile,
  uploadNames,
  vendorCollector,
} from "./upload-store.ts";

const definition = defineForm({
  formatVersion: 2,
  steps: [
    {
      id: "company",
      layout: [
        { type: "heading", text: "Company details" },
        { type: "field", field: "company" },
        { type: "field", field: "location" },
      ],
      fields: [
        { id: "company", type: "text", label: "Legal company name", required: true },
        {
          id: "location",
          type: "choice",
          label: "Where is the company registered?",
          required: true,
          options: [
            { id: "domestic", label: "United States" },
            { id: "international", label: "Outside the United States" },
          ],
        },
      ],
    },
    {
      id: "contacts",
      layout: [
        { type: "heading", text: "Company contacts" },
        { type: "field", field: "contacts" },
        { type: "field", field: "registration" },
        { type: "field", field: "partner" },
        { type: "field", field: "document" },
      ],
      fields: [
        {
          id: "contacts",
          type: "repeat",
          label: "Company contacts",
          minItems: 1,
          maxItems: 3,
          fields: [
            { id: "email", type: "email", label: "Work email", required: true },
            { id: "handlesBilling", type: "boolean", label: "Handles billing" },
            {
              id: "role",
              type: "choice",
              label: "Contact role",
              options: [
                { id: "operations", label: "Operations" },
                {
                  id: "billing",
                  label: "Billing",
                  visibleWhen: { field: "handlesBilling", equals: true },
                },
              ],
            },
            {
              id: "sites",
              type: "repeat",
              label: "Service locations",
              minItems: 0,
              maxItems: 3,
              fields: [
                { id: "city", type: "text", label: "Service city", required: true },
                { id: "onSite", type: "boolean", label: "On-site access needed" },
                {
                  id: "accessNotes",
                  type: "text",
                  label: "Site access instructions",
                  visibleWhen: { field: "onSite", equals: true },
                  requiredWhen: { field: "onSite", equals: true },
                },
              ],
            },
          ],
        },
        {
          id: "registration",
          type: "text",
          label: "Registration number",
          required: true,
          visibleWhen: { field: "location", equals: "international" },
        },
        { id: "partner", type: "lookup", label: "Fulfillment partner", source: partnerSource },
        { id: "document", type: "attachment", label: "Supporting document", maxFiles: 1 },
      ],
    },
  ],
});

interface VendorApi {
  readonly formId: string;
  readonly service: FormsService<SqlExecutor>;
  readonly forms: FormsClient<SqlExecutor>;
  readonly collector: FormsCollectorClient;
  readonly executor: TransactionalSqlExecutor;
  readonly pool: Pool;
  readonly handleSubmit: (request: Request) => Promise<Response>;
}

async function initialize(pool: Pool, schema: string): Promise<VendorApi> {
  const executor = fromPg(pool);
  await migrateForms({ executor, tenantIdType: "text", schema });
  const store = postgresFormsStore(executor, { tenantIdType: "text", schema });
  await store.checkSchema();
  await installReviewTables(pool, schema);
  await installUploadTables(pool, schema);
  await installCatalog(pool, schema);

  const service = createForms({
    store,
    receiptSecret: "local-vendor-example-receipt-secret",
    verifyAttachments: claimUploads,
    verifyLookups: verifyPartners,
  });
  const forms = service.forTenant(vendorTenant);
  let publication = await forms.getPublishedForm("intake");
  if (!publication) {
    const form = await forms.createForm({ key: "intake", definition });
    publication = await forms.publish({ form });
  }

  const api: Omit<VendorApi, "handleSubmit"> = {
    formId: publication.ref.id,
    service,
    forms,
    executor,
    pool,
    collector: forms.forCollector(vendorCollector),
  };
  const handleSubmit = createSubmitHandler({
    forms: service,
    // A real application derives both from its authenticated session.
    resolveContext: () => ({ tenantId: vendorTenant, collectorId: vendorCollector }),
    submit: ({ command }) => submitRegistration(api, command),
    onError: () => console.error("Vendor intake submission failed."),
  });
  return { ...api, handleSubmit };
}

/** Adapts a Node request to the Fetch API for handlers such as `createSubmitHandler`. */
function toFetchRequest(request: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(name, value);
  }
  const body = Readable.toWeb(request) as ReadableStream<Uint8Array>;
  return new Request(new URL(request.url ?? "/", "http://localhost"), {
    method: request.method ?? "GET",
    headers,
    body,
    duplex: "half",
  } as RequestInit);
}

async function sendFetchResponse(response: ServerResponse, fetched: Response): Promise<void> {
  response.writeHead(fetched.status, Object.fromEntries(fetched.headers));
  response.end(Buffer.from(await fetched.arrayBuffer()));
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

async function readCommand(request: IncomingMessage): Promise<unknown> {
  let body = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 32_768) throw new FormsError("INVALID_REQUEST", "The request is too large.");
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new FormsError("INVALID_REQUEST", "Expected a JSON command.");
  }
}

function inTransaction<T>(
  api: Pick<VendorApi, "executor" | "forms">,
  work: (forms: FormsTenantClient, tx: SqlExecutor) => Promise<T>,
): Promise<T> {
  return api.executor.transaction((tx) => work(api.forms.inTransaction(tx), tx));
}

function publishEdit(
  api: VendorApi,
  input: { readonly form: EditableRef; readonly definition: Definition },
) {
  if (input?.form?.id !== api.formId) throw new FormsError("NOT_FOUND", "Unknown form.");

  return inTransaction(api, async (forms) => {
    const editable = await forms.updateDefinition({
      form: input.form,
      definition: input.definition,
    });
    return forms.publish({ form: editable });
  });
}

function submitRegistration(
  api: Omit<VendorApi, "handleSubmit">,
  input: SubmitRequest,
): Promise<Receipt> {
  if (input?.intent !== "finalize" && !input?.amendsSubmissionId) {
    return api.collector.submit(input);
  }

  return inTransaction(api, async (forms, tx) => {
    const collector = forms.forCollector(vendorCollector);
    const draft = input.submission ? await collector.getSubmission(input.submission.id) : null;
    const predecessorId = input.amendsSubmissionId ?? draft?.amendsSubmissionId;
    const receipt = await collector.submit(input);
    if (receipt.replayed) return receipt;

    if (predecessorId) {
      const original = await getReviewTask(tx, predecessorId);
      if (original?.decision !== "correction_requested") {
        throw new AcceptanceRefused("CORRECTION_NOT_REQUESTED");
      }
    }
    if (receipt.status === "finalized") {
      const saved = await forms.getSubmissionForReview(receipt.submission.id);
      if (!saved || saved.form.id !== api.formId || typeof saved.answers.company !== "string") {
        throw new FormsError("NOT_FOUND", "Unknown registration.");
      }
      await enqueueReview(tx, saved.ref.id, saved.answers.company);
    }
    return receipt;
  });
}

async function correctionRequested(api: VendorApi, submissionId: string): Promise<boolean> {
  const task = await getReviewTask(api.executor, submissionId);
  if (task?.decision !== "correction_requested") return false;
  const lineage = await api.forms.getSubmissionLineageForReview(submissionId);
  return lineage?.nextSubmissionId === null;
}

function correctionAnswers(publication: PublishedForm, answers: Answers): Answers {
  if (publication.definition.formatVersion !== 2) return {};
  const writable = new Set<string>();
  for (const step of publication.definition.steps) {
    for (const field of step.fields) {
      if (field.type !== "calculated" && field.type !== "calculated_decimal")
        writable.add(field.id);
    }
  }
  return Object.fromEntries(Object.entries(answers).filter(([id]) => writable.has(id)));
}

function attachmentNames(api: VendorApi, publication: PublishedForm, answers: Answers) {
  const attachments = listAttachmentReferences(publication.definition, answers);
  return uploadNames(
    api.pool,
    attachments.flatMap((attachment) => attachment.fileIds),
  );
}

async function getCorrection(api: VendorApi, submissionId: string) {
  const original = await api.collector.getSubmissionView(submissionId);
  if (!original || original.submission.status !== "finalized") return null;
  if (!(await correctionRequested(api, submissionId))) return null;

  const publication = await api.forms.getPublishedForm("intake");
  if (!publication) return null;
  const answers = correctionAnswers(publication, original.submission.answers);
  return {
    publication,
    answers,
    uploads: await attachmentNames(api, publication, answers),
    lookupLabels: await draftPartnerLabels(api.pool, publication, answers),
  };
}

async function reviewDetail(api: VendorApi, submissionId: string) {
  const task = await getReviewTask(api.executor, submissionId);
  if (!task) return null;

  const submission = await api.forms.getSubmissionForReview(submissionId);
  if (!submission || submission.status !== "finalized") return null;

  const publication = await api.forms.getRespondentDefinition(submission.form);
  if (!publication) return null;

  const lineage = await api.forms.getSubmissionLineageForReview(submissionId);
  return {
    task,
    answers: submission.answers,
    publication,
    lineage,
    uploads: await attachmentNames(api, publication, submission.answers),
    lookupLabels: await finalizedPartnerLabels(api.pool, submissionId),
  };
}

async function serve(
  request: IncomingMessage,
  response: ServerResponse,
  api: VendorApi,
): Promise<void> {
  const path = request.url;
  try {
    if (request.method === "GET" && path === "/api/form") {
      json(response, 200, await api.forms.getPublishedForm("intake"));
      return;
    }
    if (request.method === "GET" && path === "/api/editor") {
      json(response, 200, await api.forms.getEditableForm(api.formId));
      return;
    }
    if (request.method === "GET" && path === "/api/studio") {
      const editable = await api.forms.getEditableForm(api.formId);
      const live = editable?.publishedRef
        ? await api.forms.getRevisionForReview(editable.publishedRef)
        : null;
      const history = await api.forms.listRevisions({ formId: api.formId });
      json(response, 200, { editable, live, history });
      return;
    }
    if (request.method === "POST" && path === "/api/studio/save") {
      // The service validates the definition again; the cast only names the expected shape.
      const input = (await readCommand(request)) as {
        form?: EditableRef;
        definition: Definition;
      } | null;
      if (!input?.form || input.form.id !== api.formId) {
        throw new FormsError("NOT_FOUND", "Unknown form.");
      }
      const editable = await api.forms.updateDefinition({
        form: input.form,
        definition: input.definition,
      });
      json(response, 200, { kind: "saved", editable });
      return;
    }
    if (request.method === "POST" && path === "/api/studio/publish") {
      const input = (await readCommand(request)) as PublishDefinitionInput | null;
      if (!input?.form || input.form.id !== api.formId) {
        throw new FormsError("NOT_FOUND", "Unknown form.");
      }
      if (input.expectedPublishedRevisionId === undefined) {
        throw new FormsError("INVALID_REQUEST", "Expected the reviewed live revision.");
      }
      const publication = await api.forms.publishDefinition({
        form: input.form,
        definition: input.definition,
        publicationId: input.publicationId,
        expectedPublishedRevisionId: input.expectedPublishedRevisionId,
        ...(input.previousAcceptance !== undefined && {
          previousAcceptance: input.previousAcceptance,
        }),
        ...(input.closeEarlierRevisions !== undefined && {
          closeEarlierRevisions: input.closeEarlierRevisions,
        }),
      });
      json(response, 200, { kind: "published", publication });
      return;
    }
    if (request.method === "POST" && path === "/api/studio/restore") {
      const input = (await readCommand(request)) as {
        form?: EditableRef;
        fromRevisionId?: string;
      } | null;
      if (!input?.form || input.form.id !== api.formId) {
        throw new FormsError("NOT_FOUND", "Unknown form.");
      }
      if (typeof input.fromRevisionId !== "string")
        throw new FormsError("INVALID_REQUEST", "Expected a revision ID.");
      await api.forms.restoreDefinition({ form: input.form, fromRevisionId: input.fromRevisionId });
      json(response, 200, { kind: "restored" });
      return;
    }
    if (request.method === "GET" && path?.startsWith("/api/catalog?")) {
      const params = new URL(path, "http://localhost").searchParams;
      const page = await searchPartners(
        api.pool,
        {
          tenantId: vendorTenant,
          collectorId: vendorCollector,
        },
        params,
      );
      json(response, 200, page);
      return;
    }
    if (request.method === "POST" && path?.startsWith("/api/uploads?")) {
      const filename = new URL(path, "http://localhost").searchParams.get("name") ?? "";
      json(response, 201, await uploadFile(api.pool, request, filename));
      return;
    }
    if (request.method === "POST" && path === "/api/editor") {
      const input = (await readCommand(request)) as Parameters<typeof publishEdit>[1];
      const publication = await publishEdit(api, input);
      json(response, 200, { kind: "published", publication });
      return;
    }
    if (request.method === "GET" && path?.startsWith("/api/drafts/")) {
      const view = await api.collector.getSubmissionView(path.slice("/api/drafts/".length));
      const canCorrect =
        view?.submission.status === "finalized" &&
        (await correctionRequested(api, view.submission.ref.id));
      const uploads = view
        ? await attachmentNames(api, view.publication, view.submission.answers)
        : {};
      const lookupLabels = view
        ? await draftPartnerLabels(api.pool, view.publication, view.submission.answers)
        : {};
      json(
        response,
        view ? 200 : 404,
        view ? { ...view, canCorrect, uploads, lookupLabels } : null,
      );
      return;
    }
    if (request.method === "GET" && path?.startsWith("/api/corrections/")) {
      const correction = await getCorrection(api, path.slice("/api/corrections/".length));
      json(response, correction ? 200 : 404, correction);
      return;
    }
    if (request.method === "POST" && path === "/api/preview") {
      const progress = await api.collector.previewProgress(
        (await readCommand(request)) as PreviewProgressRequest,
      );
      json(response, 200, { kind: "ready", progress });
      return;
    }
    if (request.method === "POST" && path === "/api/finalization-preview") {
      const preview = await api.collector.previewFinalization(
        (await readCommand(request)) as PreviewFinalizationRequest,
      );
      json(response, 200, { kind: "ready", preview });
      return;
    }
    if (request.method === "POST" && path === "/api/submit") {
      await sendFetchResponse(response, await api.handleSubmit(toFetchRequest(request)));
      return;
    }
    if (request.method === "GET" && path === "/api/review") {
      json(response, 200, await listReviewTasks(api.pool));
      return;
    }
    if (path?.startsWith("/api/review/")) {
      const submissionId = path.slice("/api/review/".length);
      if (request.method === "GET" && submissionId.includes("/attachments/")) {
        const [id, fileId] = submissionId.split("/attachments/");
        const task = id && fileId ? await getReviewTask(api.executor, id) : null;
        const file =
          task && fileId ? await reviewUpload(api.pool, task.submissionId, fileId) : null;
        if (!file) {
          json(response, 404, null);
          return;
        }
        response.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${file.filename}"`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        });
        response.end(file.contents);
        return;
      }
      if (request.method === "GET") {
        const detail = await reviewDetail(api, submissionId);
        json(response, detail ? 200 : 404, detail);
        return;
      }
      if (request.method === "POST") {
        const command = (await readCommand(request)) as { decision?: unknown } | null;
        const decision = command?.decision;
        if (
          decision !== "approved" &&
          decision !== "rejected" &&
          decision !== "correction_requested"
        ) {
          throw new FormsError("INVALID_REQUEST", "Unknown review decision.");
        }
        if (!(await getReviewTask(api.executor, submissionId))) {
          throw new FormsError("NOT_FOUND", "Unknown review task.");
        }
        const applied = await decideReview(api.pool, submissionId, decision);
        json(response, applied ? 200 : 409, { applied });
        return;
      }
    }
    json(response, 404, { kind: "rejected", problem: { code: "NOT_FOUND" } });
  } catch (error) {
    if (isFormsError(error)) {
      json(response, 400, {
        kind: "rejected",
        problem: {
          code: error.code,
          issues: error.issues,
          ...(error instanceof AcceptanceRefused && { reason: error.reason }),
        },
      });
      return;
    }
    console.error("Vendor intake request failed.");
    json(response, 500, { message: "The request could not be completed." });
  }
}

export function vendorApi() {
  return {
    name: "vendor-intake-api",
    async configureServer(
      server: Pick<import("vite-plus").ViteDevServer, "middlewares" | "httpServer">,
    ) {
      const connectionString = process.env.STACK_TEST_DATABASE_URL;
      if (!connectionString)
        throw new Error("Set STACK_TEST_DATABASE_URL to a disposable PostgreSQL database.");
      const pool = new Pool({ connectionString });
      pool.on("error", () => console.error("An idle vendor intake database connection closed."));
      try {
        // The browser tests install Forms into a schema of their own and drop it afterwards.
        const api = await initialize(pool, process.env.FIELDWORK_FORMS_SCHEMA ?? "forms");
        server.httpServer?.once("close", () => void pool.end());
        server.middlewares.use((request, response, next) => {
          if (!request.url?.startsWith("/api/")) {
            next();
            return;
          }
          void serve(request, response, api);
        });
      } catch (error) {
        await pool.end();
        throw error;
      }
    },
  };
}
