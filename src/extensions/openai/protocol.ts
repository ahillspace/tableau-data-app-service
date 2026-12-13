import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext } from "../provider.ts";

const host = "https://api.openai.com/v1";
const options = z.strictObject({
  allowedModels: z.array(z.string().min(1).max(255)).min(1).max(50).optional(),
  organization: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  project: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});
type Options = z.output<typeof options>;
const errors = [
  "openai-http-error",
  "openai-rate-limited",
  "openai-invalid-response",
  "openai-response-too-large",
];

export async function rawRequest(
  context: ProviderContext,
  config: Options,
  path: string,
  init: {
    method?: "GET" | "POST";
    accept?: string;
    body?: string | Buffer;
    contentType?: string;
  } = {},
) {
  return context.upstream.request({
    host,
    path,
    method: init.method ?? "GET",
    headers: [
      ["accept", init.accept ?? "application/json"],
      ...(init.contentType ? [["content-type", init.contentType] as [string, string]] : []),
      ...(config.organization
        ? [["openai-organization", config.organization] as [string, string]]
        : []),
      ...(config.project ? [["openai-project", config.project] as [string, string]] : []),
    ],
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

export async function request(
  context: ProviderContext,
  config: Options,
  path: string,
  body?: unknown,
) {
  return readProviderJson(
    await rawRequest(
      context,
      config,
      path,
      body === undefined
        ? {}
        : {
            method: "POST",
            contentType: "application/json",
            body: JSON.stringify(body),
          },
    ),
    "OpenAI",
  );
}
export function operation<I extends z.ZodType, O extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  errors?: string[];
  run(context: ProviderContext, input: z.output<I>, options: Options): Promise<unknown>;
}) {
  return defineOperation({
    name: `openai.${config.name}`,
    contractMajor: 1,
    exactInputIntegers: true,
    description: `${config.description}. Fixed OpenAI API endpoint; JSON results up to 8 MiB. No automatic retries.`,
    requirements: { apiHosts: [host], authentication: ["static"], connection: true },
    options,
    input: config.input,
    output: config.output,
    example: config.example,
    errors: [...errors, ...(config.errors ?? [])],
    async run(context) {
      const value = await config.run(context, context.input, context.options);
      if (!config.output.safeParse(value).success)
        throw new ServiceError(
          502,
          "openai-invalid-response",
          "OpenAI returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return value as z.input<O>;
    },
  });
}
