import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://harvest.greenhouse.io/v3";
const id = z.int().positive();
const time = z.string().nullable().optional();
const common = { id, created_at: time, updated_at: time };
const job = z.object({
  ...common,
  name: z.string(),
  status: z.enum(["open", "draft", "closed"]),
  requisition_id: z.string().nullable().optional(),
  confidential: z.boolean().optional(),
  is_template: z.boolean().nullable().optional(),
  department_id: id.nullable().optional(),
  opened_at: time,
  closed_at: time,
});
const opening = z.object({
  ...common,
  job_id: id,
  open: z.boolean().optional(),
  opening_id: z.string().nullable().optional(),
  sort_order: z.int().nonnegative().optional(),
  application_id: id.nullable().optional(),
  close_reason_id: id.nullable().optional(),
  target_start_on: time,
  opened_at: time,
  closed_at: time,
});
const application = z.object({
  ...common,
  job_id: id.nullable(),
  status: z.enum(["in_process", "rejected", "hired", "converted"]),
  stage_name: z.string().nullable().optional(),
  needs_decision: z.boolean().nullable().optional(),
  prospect: z.boolean().optional(),
  rejected_at: time,
  last_activity_at: time,
});
const stage = z.object({
  ...common,
  job_id: id,
  name: z.string(),
  sort_order: z.int().nonnegative().optional(),
  active: z.boolean().optional(),
  dwell_time_days: z.int().nonnegative().nullable().optional(),
});
const organization = z.object({
  ...common,
  name: z.string(),
  parent_id: id.nullable().optional(),
  external_id: z.string().nullable().optional(),
  external_parent_id: z.string().nullable().optional(),
});
const options = z.strictObject({
  jobIds: z
    .array(id)
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids).size === ids.length),
});
const input = z.union([
  z.strictObject({ perPage: z.int().min(1).max(500).default(100) }),
  z.strictObject({
    cursor: z
      .string()
      .min(1)
      .max(16384)
      .regex(/^[^\u0000-\u001f\u007f]+$/),
  }),
]);
function invalid() {
  return new ServiceError(
    502,
    "greenhouse-invalid-response",
    "Greenhouse returned invalid or out-of-scope recruiting data",
    { upstream: "may-have-been-sent" },
  );
}
function cursor(headers: [string, string][], path: string, previous?: string): string | null {
  let next: string | null = null;
  for (const [, header] of headers.filter(([name]) => name.toLowerCase() === "link")) {
    if (header.length > 32768) throw invalid();
    for (const part of header.split(/,\s*(?=<)/)) {
      const match = part.trim().match(/^<([^>]+)>\s*;\s*rel="?([^";]+)"?(?:\s*;.*)?$/);
      if (!match) throw invalid();
      if (!match[2]?.split(/\s+/).includes("next")) continue;
      let url: URL;
      try {
        url = new URL(match[1]!);
      } catch {
        throw invalid();
      }
      if (
        next !== null ||
        url.origin !== "https://harvest.greenhouse.io" ||
        url.username ||
        url.password ||
        url.hash ||
        url.pathname !== `/v3${path}` ||
        [...url.searchParams.keys()].some((key) => key !== "cursor") ||
        url.searchParams.getAll("cursor").length !== 1
      )
        throw invalid();
      const parsed = z
        .string()
        .min(1)
        .max(16384)
        .regex(/^[^\u0000-\u001f\u007f]+$/)
        .safeParse(url.searchParams.get("cursor"));
      if (!parsed.success || parsed.data === previous) throw invalid();
      next = parsed.data;
    }
  }
  return next;
}
function listing<S extends z.ZodObject>(
  name: string,
  path: string,
  schema: S,
  bound: boolean,
  fields: string[],
) {
  return defineOperation({
    name: `greenhouse.${name}.list`,
    contractMajor: 1,
    description: `Read one Harvest v3 ${name} reporting page with fixed projections; no candidate contact details, attachments, notes or writes`,
    requirements: {
      apiHosts: [host],
      authentication: ["client_credentials"],
      credentialPlacements: ["bearer"],
      connection: true,
    },
    options: bound ? options : z.strictObject({ jobIds: z.array(id).max(0).optional() }),
    input,
    output: z.object({ data: z.array(schema).max(500), nextCursor: z.string().nullable() }),
    example: { perPage: 100 },
    errors: [
      "greenhouse-http-error",
      "greenhouse-rate-limited",
      "greenhouse-invalid-response",
      "greenhouse-response-too-large",
    ],
    async run(context) {
      const query = new URLSearchParams();
      if ("cursor" in context.input) query.set("cursor", context.input.cursor);
      else {
        query.set("per_page", String(context.input.perPage));
        query.set("fields", fields.join(","));
        if (bound)
          query.set(name === "jobs" ? "ids" : "job_ids", context.options.jobIds!.join(","));
      }
      const response = await context.upstream.request({
        host,
        path: `${path}?${query}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = z
        .array(schema)
        .max("perPage" in context.input ? context.input.perPage : 500)
        .safeParse(await readProviderJson(response, "Greenhouse"));
      if (!parsed.success) throw invalid();
      if (
        bound &&
        parsed.data.some(
          (row) =>
            !context.options.jobIds!.includes((name === "jobs" ? row.id : row.job_id) as number),
        )
      )
        throw invalid();
      return {
        data: parsed.data as z.input<S>[],
        nextCursor: cursor(
          response.headers,
          path,
          "cursor" in context.input ? context.input.cursor : undefined,
        ),
      };
    },
  });
}
export const greenhouseProvider: ProviderPackage = {
  id: "greenhouse",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    listing("jobs", "/jobs", job, true, Object.keys(job.shape)),
    listing("openings", "/openings", opening, true, Object.keys(opening.shape)),
    listing("applications", "/applications", application, true, Object.keys(application.shape)),
    listing("job-interview-stages", "/job_interview_stages", stage, true, Object.keys(stage.shape)),
    listing("departments", "/departments", organization, false, Object.keys(organization.shape)),
    listing("offices", "/offices", organization, false, Object.keys(organization.shape)),
  ],
};
