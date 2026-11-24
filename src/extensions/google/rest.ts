import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation } from "../provider.ts";

export const sheets = "https://sheets.googleapis.com/v4/spreadsheets";
export const bigquery = "https://bigquery.googleapis.com/bigquery/v2";

type GoogleRequest = { path: string; method?: "GET" | "POST" | "PUT"; body?: unknown };

/** Google API bindings use exact service bases and the installed connection's Google grant. */
export function googleOperation<I extends z.ZodType, O extends z.ZodType>(
  host: string,
  name: string,
  description: string,
  input: I,
  output: O,
  example: z.JSONType,
  build: (input: z.output<I>) => GoogleRequest,
) {
  return defineOperation({
    name: `google.${name}`,
    contractMajor: 1,
    description,
    requirements: {
      apiHosts: [host],
      authentication: ["authorization_code", "jwt_bearer"],
      connection: true,
    },
    options: z.strictObject({}),
    input,
    output,
    example,
    errors: [
      "provider-http-error",
      "provider-invalid-response",
      "provider-rate-limited",
      "provider-response-too-large",
    ],
    async run({ upstream, input }) {
      const request = build(input);
      const headers: [string, string][] = [["accept", "application/json"]];
      if (request.body !== undefined) headers.push(["content-type", "application/json"]);
      const value = await readProviderJson(
        await upstream.request({
          host,
          method: request.method ?? "GET",
          path: request.path,
          headers,
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        }),
      );
      const parsed = output.safeParse(value);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Google returned an unexpected response envelope",
          {
            upstream: "may-have-been-sent",
          },
        );
      return parsed.data as z.input<O>;
    },
  });
}

export function queryString(
  parameters: Record<string, string | number | boolean | string[] | undefined>,
) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(parameters)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) query.append(name, String(item));
  }
  return query.size ? `?${query}` : "";
}
