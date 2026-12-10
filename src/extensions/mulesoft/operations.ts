import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
import { mulesoftMetricsOperations, mulesoftMonitoringOperations } from "./monitoring.ts";
import { mulesoftEuRestOperations } from "./regions.ts";
import { mulesoftRuntimeOperations } from "./runtime.ts";

const graphHost = "https://anypoint.mulesoft.com/graph/api/v2";
const accountsHost = "https://anypoint.mulesoft.com/accounts/api";
const apisHost = "https://anypoint.mulesoft.com/apimanager/api/v1";
const cloudHost = "https://anypoint.mulesoft.com/cloudhub/api";
const empty = z.strictObject({});
const segment = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/)
  .refine((value) => value !== "." && value !== "..", "A resource identifier is required");
const text = z.string().max(4096);
const paging = {
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(100).default(20),
};
const asset = z.object({
  groupId: z.string(),
  assetId: z.string(),
  version: z.string().optional(),
  name: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  type: z.string().optional(),
  status: z.string().optional(),
  otherVersions: z.array(z.object({ version: z.string() })).optional(),
});
const graphWire = z
  .object({
    data: z
      .object({ assets: z.array(asset).nullable().optional(), asset: asset.nullable().optional() })
      .nullable()
      .optional(),
    errors: z
      .array(
        z
          .object({
            message: z.string(),
            path: z.array(z.union([z.string(), z.number().int()])).optional(),
          })
          .catchall(z.json()),
      )
      .min(1)
      .optional(),
  })
  .refine((value) => value.data != null || value.errors !== undefined);
const graphOutput = z.object({
  outcome: z.enum(["success", "partial", "error"]),
  httpStatus: z.number().int(),
  data: graphWire.shape.data,
  errors: z.array(
    z.object({
      message: z.string(),
      path: z.array(z.union([z.string(), z.number().int()])).optional(),
    }),
  ),
});
const errors = [
  "mulesoft-http-error",
  "mulesoft-rate-limited",
  "mulesoft-invalid-response",
  "mulesoft-response-too-large",
];

function graph<I extends z.ZodType>(
  name: string,
  input: I,
  query: string,
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `mulesoft.exchange.${name}`,
    contractMajor: 1,
    description,
    requirements: { apiHosts: [graphHost], connection: true },
    options: empty,
    input,
    output: graphOutput,
    example,
    errors,
    async run({ upstream, input: variables }) {
      const response = await upstream.request({
        host: graphHost,
        method: "POST",
        path: "/graphql",
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: JSON.stringify({ query, variables }),
      });
      const body =
        response.status === 400
          ? await readProviderJsonBody(response, "MuleSoft")
          : await readProviderJson(response, "MuleSoft");
      const field = name === "assets.search" ? "assets" : "asset";
      const wire = z.object({
        ...graphWire.shape,
        data: (field === "assets"
          ? z.object({ assets: z.array(asset).nullable() })
          : z.object({ asset: asset.nullable() })
        )
          .nullable()
          .optional(),
      });
      const parsed = wire.safeParse(body);
      if (
        !parsed.success ||
        (!parsed.data.data && !parsed.data.errors) ||
        (field === "assets" &&
          parsed.data.data &&
          "assets" in parsed.data.data &&
          parsed.data.data.assets === null &&
          !parsed.data.errors) ||
        (response.status === 400 && !parsed.data.errors)
      )
        throw invalidResponse();
      const data = parsed.data.data ?? null;
      const failures = (parsed.data.errors ?? []).map((error) => ({
        message: "MuleSoft Graph request failed",
        ...(error.path ? { path: error.path } : {}),
      }));
      return {
        outcome: failures.length
          ? data && ("assets" in data ? data.assets : data.asset) != null
            ? ("partial" as const)
            : ("error" as const)
          : ("success" as const),
        httpStatus: response.status,
        data,
        errors: failures,
      };
    },
  });
}
function invalidResponse() {
  return new ServiceError(
    502,
    "mulesoft-invalid-response",
    "MuleSoft returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}
function rest<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  host: string,
  input: I,
  output: O,
  request: (input: z.output<I>) => {
    path: string;
    query?: Record<string, unknown>;
    headers?: [string, string][];
  },
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `mulesoft.${name}`,
    contractMajor: 1,
    description,
    requirements: { apiHosts: [host], connection: true },
    options: empty,
    input,
    output,
    example,
    errors,
    async run({ upstream, input }) {
      const selected = request(input);
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(selected.query ?? {}))
        if (value !== undefined) query.set(key, String(value));
      const body = await readProviderJson(
        await upstream.request({
          host,
          method: "GET",
          path: `${selected.path}${query.size ? `?${query}` : ""}`,
          headers: [["accept", "application/json"], ...(selected.headers ?? [])],
        }),
        "MuleSoft",
      );
      const parsed = output.safeParse(body);
      if (!parsed.success) throw invalidResponse();
      return parsed.data as z.input<O>;
    },
  });
}

const originalOperations = [
  ...mulesoftMonitoringOperations,
  rest(
    "cloudhub.applications.get",
    cloudHost,
    z.strictObject({ organizationId: segment, environmentId: segment, domain: segment }),
    z.object({
      id: z.string().optional(),
      domain: z.string(),
      status: z.string(),
      fullDomain: z.string().optional(),
      lastUpdateTime: z.number().optional(),
      muleVersion: z.union([z.string(), z.object({ version: z.string() })]).optional(),
      workers: z.union([z.number(), z.object({ amount: z.number().optional() })]).optional(),
      workerType: z.string().optional(),
      region: z.string().optional(),
    }),
    (input) => ({
      path: `/applications/${encodeURIComponent(input.domain)}`,
      headers: [
        ["X-ANYPNT-ORG-ID", input.organizationId],
        ["X-ANYPNT-ENV-ID", input.environmentId],
      ],
    }),
    { organizationId: "org-id", environmentId: "env-id", domain: "example-app" },
    "Read projected CloudHub 1.0 app/runtime status metadata with Read Applications authority; exclude properties, package, owner and network configuration.",
  ),
  rest(
    "cloudhub.schedules.list",
    cloudHost,
    z.strictObject({ organizationId: segment, environmentId: segment, domain: segment }),
    z.array(
      z.object({
        id: z.string(),
        flow: z.string().optional(),
        name: z.string().optional(),
        enabled: z.boolean().optional(),
        status: z.string().optional(),
        lastRun: z.string().nullable().optional(),
        schedule: z
          .object({
            timeUnit: z.string().optional(),
            period: z.number().optional(),
            cronExpression: z.string().optional(),
            timeZone: z.string().optional(),
          })
          .optional(),
      }),
    ),
    (input) => ({
      path: `/applications/${encodeURIComponent(input.domain)}/schedules`,
      headers: [
        ["X-ANYPNT-ORG-ID", input.organizationId],
        ["X-ANYPNT-ENV-ID", input.environmentId],
      ],
    }),
    { organizationId: "org-id", environmentId: "env-id", domain: "example-app" },
    "Read CloudHub 1.0 scheduler metadata without execution URLs or running/changing jobs; not CloudHub 2.0 schedules.",
  ),
  rest(
    "apis.get",
    apisHost,
    z.strictObject({
      organizationId: segment,
      environmentId: segment,
      environmentApiId: segment,
    }),
    z.object({
      apiId: z.number().optional(),
      organizationId: z.string(),
      environmentId: z.string(),
      instanceLabel: z.string().nullable().optional(),
      autodiscoveryInstanceName: z.string().nullable().optional(),
      assetVersion: z.string().nullable().optional(),
      productVersion: z.string().nullable().optional(),
      deprecated: z.boolean().optional(),
      lastActiveDate: z.string().nullable().optional(),
      endpoint: z
        .object({
          id: z.number().optional(),
          type: z.string().optional(),
          deploymentType: z.string().optional(),
        })
        .optional(),
      deployment: z
        .object({
          id: z.number().optional(),
          applicationName: z.string().nullable().optional(),
          gatewayVersion: z.string().nullable().optional(),
          type: z.string().optional(),
        })
        .optional(),
    }),
    ({ organizationId, environmentId, environmentApiId }) => ({
      path: `/organizations/${encodeURIComponent(organizationId)}/environments/${encodeURIComponent(environmentId)}/apis/${encodeURIComponent(environmentApiId)}`,
    }),
    { organizationId: "org-id", environmentId: "env-id", environmentApiId: "1" },
    "Read one API Manager environment instance's projected version/status/runtime metadata; View APIs Configuration is required, and endpoint/configuration secrets are omitted.",
  ),

  graph(
    "assets.search",
    z.strictObject({
      ...paging,
      searchTerm: text.optional(),
      organizationIds: z.array(segment).max(50).optional(),
      types: z
        .array(z.string().regex(/^[a-z0-9-]+$/))
        .max(20)
        .optional(),
      latestVersionsOnly: z.boolean().default(true),
      public: z.boolean().optional(),
    }),
    "query TdasExchangeSearch($searchTerm: String, $organizationIds: [String], $types: [String], $offset: Int!, $limit: Int!, $latestVersionsOnly: Boolean!, $public: Boolean) { assets(searchTerm: $searchTerm, organizationIds: $organizationIds, types: $types, offset: $offset, limit: $limit, latestVersionsOnly: $latestVersionsOnly, public: $public) { groupId assetId version name description type status } }",
    { searchTerm: "orders", offset: 0, limit: 20 },
    "Search one Exchange Graph v2 asset page. Requires Exchange Viewer for private assets; offset is explicit.",
  ),
  graph(
    "assets.get",
    z.strictObject({ groupId: segment, assetId: segment, version: segment }),
    "query TdasExchangeAsset($groupId: String!, $assetId: String!, $version: String!) { asset(groupId: $groupId, assetId: $assetId, version: $version) { groupId assetId version name description type status } }",
    { groupId: "group-id", assetId: "asset-id", version: "1.0.0" },
    "Read metadata for one exact Exchange asset version.",
  ),
  graph(
    "assets.versions",
    z.strictObject({ groupId: segment, assetId: segment }),
    "query TdasExchangeVersions($groupId: String!, $assetId: String!) { asset(groupId: $groupId, assetId: $assetId) { groupId assetId otherVersions { version } } }",
    { groupId: "group-id", assetId: "asset-id" },
    "Read documented otherVersions metadata for an Exchange asset; no invented pagination.",
  ),
  rest(
    "organizations.get",
    accountsHost,
    z.strictObject({ organizationId: segment }),
    z.object({
      id: z.string(),
      name: z.string(),
      subOrganizationIds: z.array(z.string()).optional(),
    }),
    (input) => ({ path: `/organizations/${encodeURIComponent(input.organizationId)}` }),
    { organizationId: "org-id" },
    "Read selected organization identity fields. Requires View Organization for the business group; excludes account and credential metadata.",
  ),
  rest(
    "environments.list",
    accountsHost,
    z.strictObject({
      organizationId: segment,
      ...paging,
      name: text.optional(),
      search: text.optional(),
      isProduction: z.boolean().optional(),
      type: z.enum(["production", "sandbox", "design"]).optional(),
    }),
    z.object({
      data: z.array(
        z.object({
          id: z.string(),
          organizationId: z.string(),
          name: z.string(),
          isProduction: z.boolean(),
          type: z.string(),
        }),
      ),
      total: z.number().int().nonnegative(),
    }),
    ({ organizationId, ...query }) => ({
      path: `/organizations/${encodeURIComponent(organizationId)}/environments`,
      query,
    }),
    { organizationId: "org-id", limit: 20 },
    "Read one environment page. Requires the relevant View Environment permission; selected fields exclude environment client IDs.",
  ),
  rest(
    "apis.list",
    apisHost,
    z.strictObject({
      organizationId: segment,
      environmentId: segment,
      ...paging,
      query: text.optional(),
      instanceLabel: text.optional(),
      productVersion: text.optional(),
      family: z.enum(["api", "agentic", "llm"]).optional(),
      sort: z.enum(["id", "name", "createdDate", "updatedDate"]).optional(),
      ascending: z.boolean().optional(),
    }),
    z.object({
      total: z.number().int().nonnegative(),
      assets: z.array(
        z.object({
          id: z.number().int(),
          name: z.string(),
          groupId: z.string().nullable().optional(),
          assetId: z.string().nullable().optional(),
          apis: z.array(
            z.object({
              id: z.number().int(),
              environmentId: z.string(),
              instanceLabel: z.string().nullable().optional(),
              assetVersion: z.string().nullable().optional(),
              productVersion: z.string().nullable().optional(),
            }),
          ),
        }),
      ),
    }),
    ({ organizationId, environmentId, ...query }) => ({
      path: `/organizations/${encodeURIComponent(organizationId)}/environments/${encodeURIComponent(environmentId)}/apis`,
      query,
    }),
    { organizationId: "org-id", environmentId: "env-id", limit: 20 },
    "Read one API Manager asset page with nested instances. Requires View APIs Configuration; offset/limit count assets, not instances.",
  ),
  rest(
    "cloudhub.applications.list",
    cloudHost,
    z.strictObject({ organizationId: segment, environmentId: segment }),
    z.array(
      z.object({
        domain: z.string(),
        status: z.string(),
        fullDomain: z.string().optional(),
        lastUpdateTime: z.number().optional(),
        muleVersion: z.union([z.string(), z.object({ version: z.string() })]).optional(),
      }),
    ),
    (input) => ({
      path: "/applications",
      query: { retrieveStatistics: false, period: 3600000, intervalCount: 50 },
      headers: [
        ["X-ANYPNT-ORG-ID", input.organizationId],
        ["X-ANYPNT-ENV-ID", input.environmentId],
      ],
    }),
    { organizationId: "org-id", environmentId: "env-id" },
    "Read CloudHub application identity/status inventory. Requires Read Applications in the environment; excludes application properties and credentials. Not CloudHub 2.0.",
  ),
];
export const mulesoftProvider: ProviderPackage = {
  id: "mulesoft",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    ...originalOperations,
    ...mulesoftEuRestOperations(originalOperations),
    ...mulesoftMetricsOperations(
      "https://eu1.anypoint.mulesoft.com/observability/api/v1",
      "mulesoft.eu.monitoring",
    ),
    ...mulesoftRuntimeOperations(),
    ...mulesoftRuntimeOperations("eu"),
  ],
};
