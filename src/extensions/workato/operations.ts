import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
export const workatoRegions = {
  us: "app.workato.com",
  eu: "app.eu.workato.com",
  jp: "app.jp.workato.com",
  sg: "app.sg.workato.com",
  au: "app.au.workato.com",
  il: "app.il.workato.com",
  cn: "app.workatoapp.cn",
  kr: "app.kr.workato.com",
  uk: "app.uk.workato.com",
  trial: "app.trial.workato.com",
} as const;
const pageRange = z.number().int().min(1).max(10000);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  jobId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const options = z.strictObject({
  region: z
    .enum(
      Object.keys(workatoRegions) as [
        keyof typeof workatoRegions,
        ...(keyof typeof workatoRegions)[],
      ],
    )
    .default("us"),
  folderId: id,
  recipeIds: z.array(id).max(20).default([]),
});
const recipe = z.object({
  id,
  name: z.string(),
  folder_id: id.optional(),
  project_id: id.optional(),
  running: z.boolean(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  trigger_application: z.string().optional(),
  action_applications: z.array(z.string()).max(100).optional(),
  job_succeeded_count: z.number().int().optional(),
  job_failed_count: z.number().int().optional(),
  lifetime_task_count: z.number().int().optional(),
  last_run_at: z.string().nullable().optional(),
  last_job_started_at: z.string().nullable().optional(),
  stopped_at: z.string().nullable().optional(),
  version_no: z.number().int().optional(),
});
const job = z.object({
  id: jobId,
  recipe_id: id,
  started_at: z.string().nullable().optional(),
  completed_at: z.string().nullable().optional(),
  status: z.string(),
  is_error: z.boolean().optional(),
  is_poll_error: z.boolean().optional(),
  master_job_id: jobId.nullable().optional(),
});
function operation(kind: "recipes.list" | "jobs.list" | "jobs.counts") {
  const input =
    kind === "recipes.list"
      ? z.strictObject({
          page: pageRange.default(1),
          per_page: z.number().int().min(1).max(100).default(50),
          running: z.boolean().optional(),
        })
      : kind === "jobs.list"
        ? z.strictObject({
            recipeId: id,
            offset_job_id: jobId.optional(),
            prev: z.boolean().default(false),
            status: z.enum(["succeeded", "failed", "pending"]).optional(),
          })
        : z.strictObject({});
  const result =
    kind === "recipes.list"
      ? z.object({ items: z.array(recipe).max(100) })
      : kind === "jobs.list"
        ? z.object({
            items: z.array(job).max(1000),
            job_succeeded_count: z.number().int().optional(),
            job_failed_count: z.number().int().optional(),
            job_count: z.number().int().optional(),
            job_scope_count: z.number().int().optional(),
          })
        : z.object({
            result: z.object({
              items: z
                .array(
                  z.object({
                    recipe_id: id,
                    job_succeeded_count: z.number().int().nonnegative(),
                    job_failed_count: z.number().int().nonnegative(),
                  }),
                )
                .max(20),
            }),
          });
  return defineOperation({
    name: `workato.${kind}`,
    contractMajor: 1,
    description:
      "Read one approved Workato recipe catalog/job metadata page or documented 90-day counts without recipe code, job payloads or mutations.",
    requirements: {
      authentication: ["static"],
      credentialPlacements: ["bearer"],
      ownership: ["shared"],
      connection: true,
    },
    options: options.refine(
      (v) => kind === "recipes.list" || v.recipeIds.length > 0,
      "Bind approved recipe IDs",
    ),
    input,
    output: z.object({
      httpStatus: z.number().int(),
      result,
      nextPage: z.number().int().nullable(),
      limitReached: z.boolean(),
    }),
    example: kind === "jobs.list" ? { recipeId: 1 } : {},
    async run({ input, options, upstream }) {
      const v = input as Record<string, unknown>,
        q = new URLSearchParams();
      let path = "";
      if (kind === "recipes.list") {
        q.set("folder_id", String(options.folderId));
        q.set("with_subfolders", "false");
        q.set("exclude_code", "true");
        for (const [k, value] of Object.entries(v))
          if (value !== undefined) q.set(k, String(value));
      } else if (kind === "jobs.counts") {
        path = "/job_counts";
        for (const recipeId of options.recipeIds) q.append("recipe_ids[]", String(recipeId));
      } else {
        if (!options.recipeIds.includes(Number(v.recipeId)))
          throw new ServiceError(
            400,
            "workato-recipe-not-allowed",
            "Choose an operator-approved recipe",
            { upstream: "not-sent" },
          );
        path = `/${v.recipeId}/jobs`;
        for (const [k, value] of Object.entries(v))
          if (k !== "recipeId" && value !== undefined) q.set(k, String(value));
      }
      const response = await upstream.request({
        host: `https://${workatoRegions[options.region]}/api/recipes`,
        path: `${path}?${q}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = result.safeParse(await readProviderJson(response, "Workato"));
      if (!parsed.success)
        throw new ServiceError(
          502,
          "workato-invalid-response",
          "Workato returned unexpected bounded reporting metadata",
          { upstream: "may-have-been-sent" },
        );
      const r = parsed.data as {
        items?: z.output<typeof recipe>[] | z.output<typeof job>[];
        result?: { items: { recipe_id: number }[] };
      };
      if (
        kind === "recipes.list" &&
        ((r.items?.length ?? 0) > Number(v.per_page) ||
          r.items?.some((row) => "folder_id" in row && row.folder_id !== options.folderId))
      )
        throw new ServiceError(
          502,
          "workato-binding-mismatch",
          "Workato returned another folder or exceeded the page bound",
          { upstream: "may-have-been-sent" },
        );
      if (
        (kind === "jobs.list" &&
          r.items?.some((row) => "recipe_id" in row && row.recipe_id !== v.recipeId)) ||
        (kind === "jobs.counts" &&
          r.result?.items.some((row) => !options.recipeIds.includes(row.recipe_id)))
      )
        throw new ServiceError(502, "workato-binding-mismatch", "Workato returned another recipe", {
          upstream: "may-have-been-sent",
        });
      const continuation = numericContinuation(
        kind === "recipes.list" && r.items?.length === v.per_page ? Number(v.page) + 1 : null,
        pageRange,
      );
      return {
        httpStatus: response.status,
        result: parsed.data,
        nextPage: continuation.cursor,
        limitReached: continuation.limitReached,
      };
    },
  });
}
export const workatoProvider: ProviderPackage = {
  id: "workato",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation("recipes.list"), operation("jobs.list"), operation("jobs.counts")],
};
