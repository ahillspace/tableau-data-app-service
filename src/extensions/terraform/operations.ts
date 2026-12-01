import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
import { warehouseBase } from "../warehouse-reporting.ts";

const slug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const workspaceId = z.string().regex(/^ws-[A-Za-z0-9]+$/);
const runId = z.string().regex(/^run-[A-Za-z0-9]+$/);
const options = z.strictObject({
  apiBase: warehouseBase("/api/v2"),
  organization: slug,
  workspaces: z
    .array(z.strictObject({ id: workspaceId, name: slug }))
    .max(100)
    .default([]),
});
const page = {
  page: z.number().int().min(1).max(10000).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
};
const workspace = z.object({
  id: workspaceId,
  type: z.literal("workspaces"),
  attributes: z.object({
    name: z.string(),
    "created-at": z.string().optional(),
    "updated-at": z.string().optional(),
    "execution-mode": z.string().optional(),
    "terraform-version": z.string().optional(),
    locked: z.boolean().optional(),
    "auto-apply": z.boolean().optional(),
    "resource-count": z.number().int().nonnegative().optional(),
  }),
});
const workspaceRelationships = z.object({
  workspace: z.object({ data: z.object({ id: workspaceId, type: z.literal("workspaces") }) }),
});
const run = z.object({
  id: runId,
  type: z.literal("runs"),
  attributes: z.object({
    status: z.string(),
    "created-at": z.string().optional(),
    "has-changes": z.boolean().optional(),
    "is-destroy": z.boolean().optional(),
    "plan-only": z.boolean().optional(),
    "terraform-version": z.string().optional(),
    "refresh-only": z.boolean().optional(),
  }),
  relationships: workspaceRelationships,
});
const state = z.object({
  id: z.string().regex(/^sv-[A-Za-z0-9]+$/),
  type: z.literal("state-versions"),
  attributes: z.object({
    "created-at": z.string().optional(),
    serial: z.number().int().nonnegative().optional(),
    status: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
    intermediate: z.boolean().optional(),
    "terraform-version": z.string().optional(),
  }),
});
const stateResponse = state.extend({ relationships: workspaceRelationships });
const metadata = z
  .object({
    pagination: z.object({
      "current-page": z.number().int(),
      "next-page": z.number().int().nullable(),
      "page-size": z.number().int().optional(),
      "total-count": z.number().int().nonnegative().optional(),
      "total-pages": z.number().int().nonnegative().optional(),
    }),
  })
  .optional();
const item = z.union([workspace, run, state]);
function operation(
  kind: "workspaces.list" | "workspaces.get" | "runs.list" | "runs.get" | "state-versions.list",
) {
  const single = kind.endsWith("get");
  const schema = kind.startsWith("workspaces")
    ? workspace
    : kind.startsWith("runs")
      ? run
      : stateResponse;
  return defineOperation({
    name: `terraform.${kind}`,
    contractMajor: 1,
    description:
      "Read projected Terraform workspace/run/state-version metadata; never state files, outputs, logs, variables or mutations.",
    requirements: { authentication: ["static"], connection: true },
    options,
    input:
      kind === "workspaces.list"
        ? z.strictObject({ ...page, searchName: z.string().max(128).optional() })
        : kind === "workspaces.get"
          ? z.strictObject({ workspaceId })
          : kind === "runs.get"
            ? z.strictObject({ runId })
            : z.strictObject({ ...page, workspaceId }),
    output: z.object({
      httpStatus: z.number().int(),
      data: z.union([item, z.array(item).max(100)]),
      meta: metadata,
    }),
    example:
      kind === "workspaces.list"
        ? {}
        : kind === "runs.get"
          ? { runId: "run-example" }
          : { workspaceId: "ws-example" },
    async run({ input, options, upstream }) {
      const v = input as {
        workspaceId?: string;
        runId?: string;
        page?: number;
        pageSize?: number;
        searchName?: string;
      };
      const bound = v.workspaceId
        ? options.workspaces.find((w) => w.id === v.workspaceId)
        : undefined;
      if (v.workspaceId && !bound)
        throw new ServiceError(
          400,
          "terraform-workspace-not-allowed",
          "Bind this workspace before reading its metadata",
        );
      const params = new URLSearchParams(
        !single ? { "page[number]": String(v.page), "page[size]": String(v.pageSize) } : {},
      );
      let path: string;
      if (kind === "workspaces.list") {
        path = `/organizations/${options.organization}/workspaces`;
        if (v.searchName) params.set("search[name]", v.searchName);
      } else if (kind === "workspaces.get") path = `/workspaces/${v.workspaceId}`;
      else if (kind === "runs.get") path = `/runs/${v.runId}`;
      else if (kind === "runs.list") path = `/workspaces/${v.workspaceId}/runs`;
      else {
        path = "/state-versions";
        params.set("filter[organization][name]", options.organization);
        params.set("filter[workspace][name]", bound!.name);
      }
      const response = await upstream.request({
        host: options.apiBase,
        path: `${path}${params.size ? `?${params}` : ""}`,
        method: "GET",
        headers: [["accept", "application/vnd.api+json"]],
      });
      const raw = await readProviderJson(response, "Terraform");
      const parsed = z
        .object({ data: single ? schema : z.array(schema).max(100), meta: metadata })
        .safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "terraform-invalid-response",
          "Terraform returned an unexpected metadata envelope",
          { upstream: "may-have-been-sent" },
        );
      const records = Array.isArray(parsed.data.data) ? parsed.data.data : [parsed.data.data];
      if (records.length > (single ? 1 : v.pageSize!))
        throw new ServiceError(
          502,
          "terraform-invalid-response",
          "Terraform exceeded the requested metadata page",
        );
      for (const record of records) {
        if (
          record.type === "runs" &&
          !options.workspaces.some((w) => w.id === record.relationships.workspace.data.id)
        )
          throw new ServiceError(
            502,
            "terraform-workspace-mismatch",
            "Terraform run belongs to an unbound workspace",
          );
        if (
          (kind === "workspaces.get" &&
            (record.id !== v.workspaceId ||
              (record.type === "workspaces" && record.attributes.name !== bound!.name))) ||
          (kind === "runs.get" && record.id !== v.runId) ||
          ((kind === "runs.list" || kind === "state-versions.list") &&
            record.type !== "workspaces" &&
            record.relationships.workspace.data.id !== v.workspaceId)
        )
          throw new ServiceError(
            502,
            "terraform-resource-mismatch",
            "Terraform returned a different resource",
          );
      }
      if (kind === "state-versions.list" && records.length === 0)
        return { httpStatus: response.status, data: [] };
      const data =
        kind === "state-versions.list"
          ? records.map((record) => state.parse(record))
          : parsed.data.data;
      return { httpStatus: response.status, data, meta: parsed.data.meta };
    },
  });
}
export const terraformProvider: ProviderPackage = {
  id: "terraform",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("workspaces.list"),
    operation("workspaces.get"),
    operation("runs.list"),
    operation("runs.get"),
    operation("state-versions.list"),
  ],
};
