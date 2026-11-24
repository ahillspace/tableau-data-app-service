import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation } from "../provider.ts";

const segment = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/)
  .refine((v) => v !== "." && v !== "..");
const scope = { organizationId: segment, environmentId: segment };
const number = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const application = z.object({
  status: z.string().optional(),
  desiredState: z.string().optional(),
  vCores: z.number().optional(),
  ref: z
    .object({
      groupId: z.string().optional(),
      artifactId: z.string().optional(),
      version: z.string().optional(),
      packaging: z.string().optional(),
    })
    .optional(),
});
const deployment = z.object({
  id: z.string(),
  name: z.string().optional(),
  creationDate: z.string().optional(),
  lastModifiedDate: z.string().optional(),
  status: z.string().optional(),
  target: z
    .object({
      provider: z.string().optional(),
      targetId: z.string().optional(),
      replicas: number.optional(),
    })
    .optional(),
  application: application.optional(),
  desiredVersion: z.string().optional(),
  lastSuccessfulVersion: z.string().optional(),
  replicas: z
    .array(
      z.object({
        id: z.string(),
        state: z.string().optional(),
        deploymentLocation: z.string().optional(),
        currentDeploymentVersion: z.string().optional(),
      }),
    )
    .max(200)
    .optional(),
});
export function mulesoftRuntimeOperations(region: "us" | "eu" = "us") {
  const origin =
    region === "us" ? "https://anypoint.mulesoft.com" : "https://eu1.anypoint.mulesoft.com";
  const prefix = region === "us" ? "mulesoft" : "mulesoft.eu";
  const amc = `${origin}/amc/application-manager/api/v2`,
    apim = `${origin}/apimanager/api/v1`;
  function read<I extends z.ZodType, O extends z.ZodType>(
    name: string,
    host: string,
    input: I,
    output: O,
    route: (v: z.output<I>) => string,
    example: z.JSONType,
    description: string,
  ) {
    return defineOperation({
      name: `${prefix}.${name}`,
      contractMajor: 1,
      description,
      requirements: { apiHosts: [host], connection: true },
      options: z.strictObject({}),
      input,
      output,
      example,
      async run({ input, upstream }) {
        const response = await upstream.request({
          host,
          path: route(input),
          method: "GET",
          headers: [["accept", "application/json"]],
        });
        const parsed = output.safeParse(await readProviderJson(response, "MuleSoft"));
        if (!parsed.success)
          throw new ServiceError(
            502,
            "mulesoft-invalid-response",
            "MuleSoft returned unsupported bounded runtime metadata",
            { upstream: "may-have-been-sent" },
          );
        const selected = input as { deploymentId?: string; limit?: number };
        const record = parsed.data as { id?: string; contracts?: unknown[] };
        if (
          (selected.deploymentId && record.id !== selected.deploymentId) ||
          (selected.limit !== undefined &&
            record.contracts &&
            record.contracts.length > selected.limit)
        )
          throw new ServiceError(
            502,
            "mulesoft-invalid-response",
            "MuleSoft returned metadata outside the requested resource/page",
            { upstream: "may-have-been-sent" },
          );
        return parsed.data as z.input<O>;
      },
    });
  }
  const base = (v: { organizationId: string; environmentId: string }) =>
    `/organizations/${v.organizationId}/environments/${v.environmentId}`;
  return [
    read(
      "cloudhub2.deployments.list",
      amc,
      z.strictObject(scope),
      z.object({ total: number, items: z.array(deployment).max(200) }),
      (v) => `${base(v)}/deployments`,
      { organizationId: "org-id", environmentId: "env-id" },
      "Read one provider-default deployment inventory response, locally capped at200; deploymentQuery/paging encoding is not invented.",
    ),
    read(
      "cloudhub2.deployments.get",
      amc,
      z.strictObject({ ...scope, deploymentId: segment }),
      deployment,
      (v) => `${base(v)}/deployments/${v.deploymentId}`,
      { organizationId: "org-id", environmentId: "env-id", deploymentId: "deployment-id" },
      "Read CloudHub2/RuntimeFabric deployment, application and replica state without configurations, properties, integrations or diagnostic messages.",
    ),
    read(
      "cloudhub2.alerts.history",
      amc,
      z.strictObject({ ...scope, alertId: segment }),
      z.object({
        data: z
          .array(z.object({ triggeredAt: number.optional(), severity: z.string().optional() }))
          .max(1000),
        total: number,
      }),
      (v) => `${base(v)}/alerts/${v.alertId}/history`,
      { organizationId: "org-id", environmentId: "env-id", alertId: "alert-id" },
      "Read one bounded alert-history response with trigger times/severity only; no context, condition, action, message or notification recipients.",
    ),
    read(
      "apis.policies.list",
      apim,
      z.strictObject({ ...scope, apiId: segment }),
      z
        .array(
          z.object({
            id: number,
            policyTemplateId: z.string().optional(),
            order: number.optional(),
            disabled: z.boolean().optional(),
            groupId: z.string().optional(),
            assetId: z.string().optional(),
            assetVersion: z.string().optional(),
            type: z.string().optional(),
            apiId: number.optional(),
          }),
        )
        .max(200),
      (v) => `${base(v)}/apis/${v.apiId}/policies?fullInfo=false&standalone=false`,
      { organizationId: "org-id", environmentId: "env-id", apiId: "123" },
      "Read active/disabled applied-policy metadata with fullInfofalse and no policy configuration, templates or secrets.",
    ),
    read(
      "apis.contracts.list",
      apim,
      z.strictObject({
        ...scope,
        apiId: segment,
        offset: number.default(0),
        limit: z.number().int().min(1).max(100).default(20),
        status: z.enum(["approved", "pending", "revoked", "rejected"]).optional(),
      }),
      z.object({
        total: number,
        contracts: z
          .array(
            z.object({
              id: number,
              status: z.string(),
              approvedDate: z.string().nullable().optional(),
              rejectedDate: z.string().nullable().optional(),
              revokedDate: z.string().nullable().optional(),
              applicationId: number.optional(),
              application: z.object({ id: number, name: z.string().optional() }).optional(),
              tierId: number.optional(),
              tier: z.object({ id: number, name: z.string().optional() }).optional(),
            }),
          )
          .max(100),
      }),
      (v) =>
        `${base(v)}/apis/${v.apiId}/contracts?${new URLSearchParams({ offset: String(v.offset), limit: String(v.limit), includeExtraApplicationData: "false", includeExtraRedirections: "false", ...(v.status ? { status: v.status } : {}) })}`,
      { organizationId: "org-id", environmentId: "env-id", apiId: "123" },
      "Read one contract metadata page with application/tier identities and status; no client IDs/secrets, redirect URIs or extra application data.",
    ),
  ];
}
