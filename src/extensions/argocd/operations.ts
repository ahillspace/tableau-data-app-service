import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
import { warehouseBase } from "../warehouse-reporting.ts";

const name = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/)
  .refine((v) => !v.includes(".."));
const options = z.strictObject({
  apiBase: warehouseBase("/api/v1"),
  project: name,
  appNamespace: name,
  applicationNames: z.array(name).max(100).default([]),
});
const app = z.object({
  metadata: z.object({
    name,
    namespace: name,
    creationTimestamp: z.string().optional(),
    resourceVersion: z.string().optional(),
  }),
  spec: z.object({
    project: name,
    destination: z
      .object({ namespace: z.string().optional(), name: z.string().optional() })
      .optional(),
  }),
  status: z
    .object({
      health: z.object({ status: z.string().max(64) }).optional(),
      sync: z
        .object({
          status: z.string().max(64),
          revision: z.string().max(1024).optional(),
          revisions: z.array(z.string().max(1024)).max(20).optional(),
        })
        .optional(),
      reconciledAt: z.string().optional(),
      observedAt: z.string().optional(),
      operationState: z
        .object({
          phase: z.string().max(64),
          startedAt: z.string().optional(),
          finishedAt: z.string().optional(),
          retryCount: z.number().int().nonnegative().optional(),
        })
        .optional(),
    })
    .optional(),
});
function operation(single: boolean) {
  return defineOperation({
    name: `argocd.applications.${single ? "get" : "list"}`,
    contractMajor: 1,
    description:
      "Read bounded projected Argo CD application sync/health metadata for a fixed project/application namespace without refresh, manifests or deployment mutations.",
    requirements: { authentication: ["static"], connection: true },
    options,
    input: single ? z.strictObject({ name }) : z.strictObject({}),
    output: z.object({
      httpStatus: z.number().int(),
      applications: z.array(app).max(100),
      resourceVersion: z.string().optional(),
    }),
    example: single ? { name: "example" } : {},
    async run({ input, options, upstream }) {
      const selected = (input as { name?: string }).name;
      if (
        selected &&
        options.applicationNames.length &&
        !options.applicationNames.includes(selected)
      )
        throw new ServiceError(
          400,
          "argocd-application-not-allowed",
          "Select an operator-allowlisted application",
        );
      const params = new URLSearchParams({
        project: options.project,
        appNamespace: options.appNamespace,
      });
      if (!single && options.applicationNames.length)
        for (const n of options.applicationNames)
          params.append("names", `${options.appNamespace}/${n}`);
      const response = await upstream.request({
        host: options.apiBase,
        path: `/applications${single ? `/${encodeURIComponent(selected!)}` : ""}?${params}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "ArgoCD");
      const parsed = (
        single
          ? app
          : z.object({
              items: z
                .array(app)
                .max(100)
                .nullable()
                .transform((v) => v ?? []),
              metadata: z.object({ resourceVersion: z.string().optional() }).optional(),
            })
      ).safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "argocd-invalid-response",
          "Argo CD returned an unexpected bounded application response",
          { upstream: "may-have-been-sent" },
        );
      const list = single
        ? [app.parse(parsed.data)]
        : (parsed.data as { items: z.output<typeof app>[] }).items;
      for (const a of list)
        if (
          a.spec.project !== options.project ||
          a.metadata.namespace !== options.appNamespace ||
          (selected && a.metadata.name !== selected) ||
          (options.applicationNames.length && !options.applicationNames.includes(a.metadata.name))
        )
          throw new ServiceError(
            502,
            "argocd-application-mismatch",
            "Argo CD returned an application outside the fixed reporting context",
            { upstream: "may-have-been-sent" },
          );
      const version = single
        ? list[0]?.metadata.resourceVersion
        : (parsed.data as { metadata?: { resourceVersion?: string } }).metadata?.resourceVersion;
      return {
        httpStatus: response.status,
        applications: list,
        ...(version ? { resourceVersion: version } : {}),
      };
    },
  });
}
export const argocdProvider: ProviderPackage = {
  id: "argocd",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation(false), operation(true)],
};
