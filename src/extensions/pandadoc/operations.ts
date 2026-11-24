import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.pandadoc.com";
const empty = z.strictObject({});
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const document = z.object({
  id,
  name: z.string(),
  status: z.string(),
  date_created: z.string().optional(),
  date_modified: z.string().nullish(),
  date_sent: z.string().nullish(),
  date_completed: z.string().nullish(),
  expiration_date: z.string().nullish(),
  version: z.string().nullish(),
});
const input = z.strictObject({ documentId: id });
const listInput = z
  .strictObject({
    page: z.int().positive().default(1),
    count: z.int().min(1).max(100).default(50),
    createdFrom: z.iso.datetime(),
    createdTo: z.iso.datetime(),
  })
  .refine((i) => {
    const d = Date.parse(i.createdTo) - Date.parse(i.createdFrom);
    return d > 0 && d <= 31 * 86400000;
  });
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "PandaDoc returned an unexpected document reporting response",
    { upstream: "may-have-been-sent" },
  );
}
function operation<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  path(i: z.output<I>): string;
  project?(v: unknown, i: z.output<I>): unknown;
  detail?: boolean;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["authorization_code"], connection: true, apiHosts: [host] },
    options: empty,
    input: c.input,
    output: c.output,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const v = await readProviderJson(
        await context.upstream.request({
          host,
          path: c.path(context.input),
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = c.output.safeParse(c.project ? c.project(v, context.input) : v);
      if (
        !p.success ||
        (c.detail &&
          (p.data as { id: string }).id !== (context.input as { documentId: string }).documentId)
      )
        throw invalid();
      return p.data as z.input<O>;
    },
  });
}
export const pandadocProvider: ProviderPackage = {
  id: "pandadoc",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "pandadoc.documents.list",
      description: "Read one explicit <=31-day document metadata page without recipients/content.",
      input: listInput,
      output: z.strictObject({
        results: z.array(document),
        page: z.int(),
        limitReached: z.boolean(),
      }),
      example: {
        createdFrom: "2026-11-01T00:00:00Z",
        createdTo: "2026-11-24T00:00:00Z",
        count: 50,
      },
      path: (i) =>
        `/public/v1/documents?${new URLSearchParams({ page: String(i.page), count: String(i.count), created_from: i.createdFrom, created_to: i.createdTo, order_by: "date_created" })}`,
      project: (v, i) => {
        const p = z.object({ results: z.array(document) }).safeParse(v);
        return p.success && p.data.results.length <= i.count
          ? { ...p.data, page: i.page, limitReached: p.data.results.length === i.count }
          : null;
      },
    }),
    operation({
      name: "pandadoc.documents.status",
      description:
        "Read one document's actual provider status/timestamps without triggering follow-up actions.",
      input,
      output: document,
      example: { documentId: "BhVzRcxH9Z2LgfPPGXFUBa" },
      path: (i) => `/public/v1/documents/${i.documentId}`,
      detail: true,
    }),
    operation({
      name: "pandadoc.documents.details",
      description:
        "Read compact document/workflow metadata while excluding fields, tokens, pricing tables, recipients and raw content.",
      input,
      output: document.extend({
        content_date_modified: z.string().optional(),
        ref_number: z.string().optional(),
        folder_uuid: z.string().nullish(),
        tags: z.array(z.string()).optional(),
      }),
      example: { documentId: "BhVzRcxH9Z2LgfPPGXFUBa" },
      path: (i) => `/public/v1/documents/${i.documentId}/details`,
      detail: true,
    }),
    operation({
      name: "pandadoc.documents.audit",
      description:
        "Read one v2 document audit page projected to event ID/action code/timestamp, excluding user, reason and IP.",
      input: z.strictObject({
        documentId: id,
        limit: z.int().min(1).max(100).default(50),
        offset: z.int().nonnegative().default(0),
      }),
      output: z.object({
        count: z.int().nonnegative(),
        results: z.array(z.object({ id: z.string(), action: z.int(), date_created: z.string() })),
      }),
      example: { documentId: "BhVzRcxH9Z2LgfPPGXFUBa", limit: 50 },
      path: (i) =>
        `/public/v2/documents/${i.documentId}/audit-trail?${new URLSearchParams({ limit: String(i.limit), offset: String(i.offset) })}`,
    }),
  ],
};
