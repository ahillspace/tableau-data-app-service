import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const apiBase = z
  .string()
  .regex(/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?(?:\/[A-Za-z0-9_-]+)*$/);
const baseOptions = z.strictObject({ apiBase });
const options = z.strictObject({
  apiBase,
  namespace: z.string().regex(/^(?:default|org-[1-9][0-9]*|stacks-[1-9][0-9]*)$/),
});
const uid = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const empty = z.strictObject({});
const page = z.strictObject({
  limit: z.int().min(1).max(100).default(50),
  continue: z.string().min(1).max(16384).optional(),
});
const metadata = z.object({
  name: z.string(),
  namespace: z.string().optional(),
  resourceVersion: z.string().optional(),
  generation: z.int().optional(),
  creationTimestamp: z.string().optional(),
});
const dashboard = z.object({
  kind: z.literal("Dashboard"),
  apiVersion: z.string(),
  metadata,
  spec: z.object({
    title: z.string(),
    tags: z.array(z.string()).optional(),
    schemaVersion: z.int().optional(),
    version: z.int().optional(),
    panels: z
      .array(
        z.object({
          id: z.int().optional(),
          title: z.string().optional(),
          type: z.string().optional(),
        }),
      )
      .optional(),
  }),
});
const folder = z.object({
  kind: z.literal("Folder"),
  apiVersion: z.string(),
  metadata,
  spec: z.object({ title: z.string() }),
});
const listMetadata = z.object({
  continue: z.string().optional(),
  resourceVersion: z.string().optional(),
  remainingItemCount: z.int().nonnegative().optional(),
});
const datasource = z.object({
  id: z.int().optional(),
  uid: z.string(),
  name: z.string(),
  type: z.string(),
  access: z.string().optional(),
  isDefault: z.boolean().optional(),
  readOnly: z.boolean().optional(),
});
const apiHost = (options: { apiBase: string }) => options.apiBase;
function operation<
  I extends z.ZodType,
  O extends z.ZodType,
  W extends z.ZodType<{ apiBase: string }>,
>(c: {
  name: string;
  description: string;
  input: I;
  options: W;
  output: O;
  example: z.JSONType;
  path(i: z.output<I>, o: z.output<W>): string;
  kind?: "dashboard" | "folder";
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true },
    input: c.input,
    options: c.options,
    requiredApiHosts: (options) => [apiHost(options)],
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
          host: apiHost(context.options),
          path: c.path(context.input, context.options),
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const parsed = c.output.safeParse(v);
      if (!parsed.success) throw invalid();
      if (c.kind) {
        const o = context.options as z.output<typeof options>;
        const value = parsed.data as {
          items?: unknown[];
          apiVersion?: string;
          metadata?: { namespace?: string };
        };
        if (value.apiVersion !== `${c.kind}.grafana.app/v1`) throw invalid();
        const items = value.items ?? [value];
        for (const item of items) {
          const resource = item as { apiVersion: string; metadata: { namespace?: string } };
          if (
            resource.apiVersion !== `${c.kind}.grafana.app/v1` ||
            (resource.metadata.namespace !== undefined &&
              resource.metadata.namespace !== o.namespace)
          )
            throw invalid();
        }
      }
      return parsed.data as z.input<O>;
    },
  });
}
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Grafana returned an unexpected resource schema or namespace",
    { upstream: "may-have-been-sent" },
  );
}
function resource(o: z.output<typeof options>, kind: "dashboard" | "folder") {
  return `/apis/${kind}.grafana.app/v1/namespaces/${o.namespace}/${kind}s`;
}
const paging = (i: z.output<typeof page>) =>
  new URLSearchParams({
    limit: String(i.limit),
    ...(i.continue === undefined ? {} : { continue: i.continue }),
  });
export const grafanaProvider: ProviderPackage = {
  id: "grafana",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "grafana.dashboards.list",
      description:
        "Read one stable v1 dashboard metadata page without targets, links or credentials.",
      input: page,
      options,
      output: z.object({
        kind: z.literal("DashboardList"),
        apiVersion: z.string(),
        metadata: listMetadata.optional(),
        items: z.array(dashboard),
      }),
      example: { limit: 50 },
      kind: "dashboard",
      path: (i, o) => `${resource(o, "dashboard")}?${paging(i)}`,
    }),
    operation({
      name: "grafana.dashboards.get",
      description: "Read projected dashboard and top-level panel metadata using metadata.name.",
      input: z.strictObject({ uid }),
      options,
      output: dashboard,
      example: { uid: "sales-summary" },
      kind: "dashboard",
      path: (i, o) => `${resource(o, "dashboard")}/${i.uid}`,
    }),
    operation({
      name: "grafana.folders.list",
      description: "Read one stable v1 folder metadata page.",
      input: page,
      options,
      output: z.object({
        kind: z.literal("FolderList"),
        apiVersion: z.string(),
        metadata: listMetadata.optional(),
        items: z.array(folder),
      }),
      example: { limit: 50 },
      kind: "folder",
      path: (i, o) => `${resource(o, "folder")}?${paging(i)}`,
    }),
    operation({
      name: "grafana.folders.get",
      description: "Read one stable v1 folder by metadata.name.",
      input: z.strictObject({ uid }),
      options,
      output: folder,
      example: { uid: "sales" },
      kind: "folder",
      path: (i, o) => `${resource(o, "folder")}/${i.uid}`,
    }),
    operation({
      name: "grafana.datasources.list",
      description:
        "Legacy unpaged datasource inventory projected to non-secret identities and types.",
      input: empty,
      options: baseOptions,
      output: z.array(datasource),
      example: {},
      path: () => "/api/datasources",
    }),
    operation({
      name: "grafana.datasources.get",
      description:
        "Legacy datasource identity metadata by UID, excluding URL, JSON settings and credentials.",
      input: z.strictObject({ uid }),
      options: baseOptions,
      output: datasource,
      example: { uid: "metrics" },
      path: (i) => `/api/datasources/uid/${i.uid}`,
    }),
  ],
};
