import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation } from "../provider.ts";

const empty = z.strictObject({});
const strings = z.array(z.string().max(4096)).max(10000);
const discovery = z.object({
  issuer: z.literal("https://slack.com"),
  authorization_endpoint: z.literal("https://slack.com/openid/connect/authorize"),
  token_endpoint: z.literal("https://slack.com/api/openid.connect.token"),
  userinfo_endpoint: z.literal("https://slack.com/api/openid.connect.userInfo"),
  jwks_uri: z.literal("https://slack.com/openid/connect/keys"),
  scopes_supported: strings,
  response_types_supported: strings,
  response_modes_supported: strings,
  grant_types_supported: strings,
  subject_types_supported: strings,
  id_token_signing_alg_values_supported: strings,
  claims_supported: strings.optional(),
  claims_parameter_supported: z.boolean().optional(),
  request_parameter_supported: z.boolean().optional(),
  request_uri_parameter_supported: z.boolean().optional(),
  token_endpoint_auth_methods_supported: strings.optional(),
});
const publicKey = z.object({
  kty: z.literal("RSA"),
  kid: z.string().min(1).max(512),
  alg: z.literal("RS256"),
  use: z.literal("sig").optional(),
  n: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .min(128)
    .max(2048),
  e: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .min(1)
    .max(16),
});

function publicGet<O extends z.ZodType>(
  name: string,
  host: string,
  path: string,
  output: O,
  description: string,
) {
  return defineOperation({
    name,
    contractMajor: 1,
    description,
    requirements: { apiHosts: [host], authentication: ["none"], connection: false },
    options: empty,
    input: empty,
    output,
    example: {},
    errors: [
      "slack-http-error",
      "slack-rate-limited",
      "slack-invalid-response",
      "slack-response-too-large",
    ],
    async run(context) {
      const response = await context.upstream.request({
        host,
        path,
        method: "GET",
        credentials: "omit",
        headers: [["accept", "application/json"]],
      });
      const value = await readProviderJson(response, "Slack");
      const parsed = output.safeParse(value);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "slack-invalid-response",
          "Slack returned invalid public metadata",
          { upstream: "may-have-been-sent" },
        );
      // Return the validated projection, never unknown fields from public JSON.
      return parsed.data as z.input<O>;
    },
  });
}

export const slackPublicOperations = [
  publicGet(
    "slack.audit.actions.list",
    "https://api.slack.com/audit/v1",
    "/actions",
    z.object({ actions: z.record(z.string().max(256), strings) }),
    "List public Audit Logs action names by category without an Enterprise connection.",
  ),
  publicGet(
    "slack.audit.schemas.list",
    "https://api.slack.com/audit/v1",
    "/schemas",
    z.object({ schemas: z.array(z.record(z.string(), z.json())).max(10000) }),
    "Read public Audit Logs object schema descriptions; these are definitions, not organization records.",
  ),
  publicGet(
    "slack.openid.configuration.get",
    "https://slack.com",
    "/.well-known/openid-configuration",
    discovery,
    "Inspect Slack's public OpenID configuration. Does not perform authentication or follow discovered URLs.",
  ),
  publicGet(
    "slack.openid.keys.list",
    "https://slack.com",
    "/openid/connect/keys",
    z.object({ keys: z.array(publicKey).min(1).max(100) }),
    "Read Slack's public RSA signing keys. This metadata operation does not validate an identity token or establish a login.",
  ),
] as const;
