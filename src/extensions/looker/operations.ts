import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

// Preserve an explicitly configured API port, including :443 when the instance requires it.
const options = z.strictObject({
  apiBase: z
    .string()
    .regex(/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\/api\/4\.0$/),
});
const empty = z.strictObject({});
const name = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,199}$/);
const id = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_:-]{0,199}$/);
const field = z.string().regex(/^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/);
const row = z.record(z.string(), z.json());
const fieldInfo = z.object({
  name: z.string(),
  label: z.string().nullish(),
  type: z.string().nullish(),
  description: z.string().nullish(),
  hidden: z.boolean().nullish(),
});
const dashboard = z.object({
  id: z.string(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  dashboard_elements: z
    .array(
      z.object({
        id: z.string(),
        title: z.string().nullish(),
        type: z.string().nullish(),
        query_id: z.string().nullish(),
        look_id: z.string().nullish(),
      }),
    )
    .optional(),
});
const queryInput = z.strictObject({
  model: name,
  explore: name,
  fields: z.array(field).min(1).max(100),
  filters: z.record(field, z.string()).optional(),
  sorts: z
    .array(z.string().regex(/^[A-Za-z0-9_]+\.[A-Za-z0-9_]+(?: (?:asc|desc))?$/))
    .max(20)
    .optional(),
  limit: z.int().min(1).max(10000).default(1000),
  timezone: z.string().min(1).max(100).optional(),
});
const queryOutput = z.strictObject({
  rows: z.array(row),
  requestedLimit: z.int(),
  limitReached: z.boolean(),
});
function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  path(input: z.output<I>): string;
  body?(input: z.output<I>): unknown;
  project?(value: unknown, input: z.output<I>): unknown;
  preserveUnsafeIntegers?: boolean;
}) {
  return defineOperation({
    name: config.name,
    description: config.description,
    contractMajor: 1,
    requirements: { authentication: ["static", "authorization_code"], connection: true },
    options,
    input: config.input,
    output: config.output,
    example: config.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const body = config.body?.(context.input);
      const response = await context.upstream.request({
        host: context.options.apiBase,
        path: config.path(context.input),
        method: body === undefined ? "GET" : "POST",
        headers: [
          ["accept", "application/json"],
          ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const value = await readProviderJson(response, "Provider", {
        preserveUnsafeIntegers: config.preserveUnsafeIntegers ?? false,
      });
      const result = config.output.safeParse(
        config.project ? config.project(value, context.input) : value,
      );
      if (!result.success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Looker returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return result.data as z.input<O>;
    },
  });
}
export const lookerProvider: ProviderPackage = {
  id: "looker",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "looker.models.list",
      description: "Discover accessible LookML models and Explores.",
      input: empty,
      output: z.array(
        z.object({
          name: z.string(),
          label: z.string().nullish(),
          project_name: z.string().nullish(),
          explores: z
            .array(
              z.object({
                name: z.string(),
                label: z.string().nullish(),
                description: z.string().nullish(),
              }),
            )
            .nullish(),
        }),
      ),
      example: {},
      path: () => "/lookml_models?fields=name,label,project_name,explores(name,label,description)",
    }),
    operation({
      name: "looker.explores.get",
      description: "Read an Explore's fields before building a query.",
      input: z.strictObject({ model: name, explore: name }),
      output: z.object({
        name: z.string(),
        label: z.string().nullish(),
        description: z.string().nullish(),
        fields: z
          .object({
            dimensions: z.array(fieldInfo).nullish(),
            measures: z.array(fieldInfo).nullish(),
            filters: z.array(fieldInfo).nullish(),
            parameters: z.array(fieldInfo).nullish(),
          })
          .nullish(),
      }),
      example: { model: "sales", explore: "orders" },
      path: (i) =>
        `/lookml_models/${i.model}/explores/${i.explore}?fields=name,label,description,fields(dimensions(name,label,type,description,hidden),measures(name,label,type,description,hidden),filters(name,label,type,description,hidden),parameters(name,label,type,description,hidden))`,
    }),
    operation({
      name: "looker.dashboards.search",
      description: "Search one offset page of accessible dashboard metadata.",
      input: z.strictObject({
        title: z.string().max(200).optional(),
        limit: z.int().min(1).max(100).default(50),
        offset: z.int().nonnegative().default(0),
      }),
      output: z.array(dashboard),
      example: { title: "Sales%" },
      path: (i) =>
        `/dashboards/search?${new URLSearchParams({ fields: "id,title,description", sorts: "id", limit: String(i.limit), offset: String(i.offset), ...(i.title === undefined ? {} : { title: i.title }) })}`,
    }),
    operation({
      name: "looker.dashboards.get",
      description: "Get dashboard and tile identities without executing its queries.",
      input: z.strictObject({ dashboardId: id }),
      output: dashboard,
      example: { dashboardId: "42" },
      path: (i) =>
        `/dashboards/${encodeURIComponent(i.dashboardId)}?fields=id,title,description,dashboard_elements(id,title,type,query_id,look_id)`,
    }),
    operation({
      name: "looker.queries.run",
      description: "Run one bounded inline production LookML query; may execute warehouse SQL.",
      input: queryInput,
      output: queryOutput,
      preserveUnsafeIntegers: true,
      example: { model: "sales", explore: "orders", fields: ["orders.count"], limit: 100 },
      path: () =>
        "/queries/run/json?cache=true&force_production=true&apply_formatting=false&apply_vis=false",
      body: (i) => ({
        model: i.model,
        view: i.explore,
        fields: i.fields,
        limit: String(i.limit),
        ...(i.filters === undefined ? {} : { filters: i.filters }),
        ...(i.sorts === undefined ? {} : { sorts: i.sorts }),
        ...(i.timezone === undefined ? {} : { query_timezone: i.timezone }),
      }),
      project: (v, i) => {
        if (!Array.isArray(v) || v.length > i.limit)
          throw new ServiceError(
            502,
            "provider-invalid-response",
            "Looker returned an unexpected bounded query response",
            { upstream: "may-have-been-sent" },
          );
        return { rows: v, requestedLimit: i.limit, limitReached: v.length === i.limit };
      },
    }),
  ],
};
