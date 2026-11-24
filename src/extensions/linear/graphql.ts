import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { defineOperation } from "../provider.ts";

export const linearGraphqlOrigin = "https://api.linear.app";
/** Official Linear SDK schema verified when these documents were authored. */
export const linearSchemaSource =
  "https://github.com/linear/linear/blob/2ca00918e3ae699a0aa1a6b07330b433397cd201/packages/sdk/src/schema.graphql";
export const id = z.string().min(1).max(256);
export const page = {
  first: z.number().int().min(1).max(100).default(25),
  after: z.string().max(4096).optional(),
};
export const empty = z.strictObject({});
export const pageFields = "pageInfo { hasNextPage endCursor }";
export const issueFields = "id identifier title url updatedAt state { id name }";
const wireEnvelope = z
  .object({
    data: z.record(z.string(), z.json()).nullable().optional(),
    errors: z
      .array(
        z
          .object({
            message: z.string(),
            path: z.array(z.union([z.string(), z.number().int()])).optional(),
            extensions: z.record(z.string(), z.json()).optional(),
          })
          .catchall(z.json()),
      )
      .min(1)
      .optional(),
  })
  .refine(
    (result) => result.data != null || result.errors !== undefined,
    "GraphQL data or errors required",
  );
const safeCodes = new Set([
  "RATELIMITED",
  "AUTHENTICATION_ERROR",
  "FORBIDDEN",
  "BAD_USER_INPUT",
  "INTERNAL_SERVER_ERROR",
  "GRAPHQL_VALIDATION_FAILED",
]);
const responseSchema = z.object({
  outcome: z.enum(["success", "partial", "error"]),
  httpStatus: z.number().int(),
  data: z.record(z.string(), z.json()).nullable(),
  errors: z.array(
    z.object({
      message: z.string(),
      path: z.array(z.union([z.string(), z.number().int()])).optional(),
      code: z.string().optional(),
    }),
  ),
});

export function graphql<I extends z.ZodType>(
  name: string,
  input: I,
  query: string,
  example: z.JSONType,
  description: string,
  mapVariables?: (input: z.output<I>) => unknown,
) {
  return defineOperation({
    name: `linear.${name}`,
    contractMajor: 1,
    description,
    requirements: { apiHosts: [linearGraphqlOrigin], connection: true },
    options: empty,
    input,
    output: responseSchema,
    example,
    errors: [
      "linear-http-error",
      "linear-rate-limited",
      "linear-response-too-large",
      "linear-invalid-response",
    ],
    async run({ upstream, input: variables }) {
      const response = await upstream.request({
        host: linearGraphqlOrigin,
        method: "POST",
        path: "/graphql",
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: JSON.stringify({
          query,
          variables: mapVariables ? mapVariables(variables) : variables,
        }),
      });
      // GraphQL request errors may arrive with HTTP 400. Preserve their envelope, not fake success.
      const result =
        response.status === 400
          ? await readProviderJsonBody(response, "Linear")
          : await readProviderJson(response, "Linear");
      const parsed = wireEnvelope.safeParse(result);
      if (!parsed.success || (response.status === 400 && !parsed.data.errors))
        throw new ServiceError(
          502,
          "linear-invalid-response",
          "Linear returned an invalid GraphQL envelope",
          { upstream: "may-have-been-sent" },
        );
      const errors = (parsed.data.errors ?? []).map((error) => ({
        message: "Linear GraphQL request failed",
        ...(error.path ? { path: error.path } : {}),
        ...(typeof error.extensions?.code === "string" && safeCodes.has(error.extensions.code)
          ? { code: error.extensions.code }
          : {}),
      }));
      const data = parsed.data.data ?? null;
      const refused =
        data &&
        Object.values(data).some(
          (value) =>
            value !== null &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            value.success === false,
        );
      if (refused && !errors.length)
        errors.push({
          message: "Linear mutation reported success false",
          code: "MUTATION_REJECTED",
        });
      return {
        outcome: errors.length
          ? data && !refused
            ? ("partial" as const)
            : ("error" as const)
          : ("success" as const),
        httpStatus: response.status,
        data,
        errors,
      };
    },
  });
}
