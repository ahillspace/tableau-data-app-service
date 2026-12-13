import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { bedrockModelId, bedrockRegion } from "../contracts/bedrock.ts";
import { marketoInstanceOrigin } from "../contracts/marketo.ts";
import { AWS_JSON_SERVICES, requiresCredentialKeyId } from "../contracts/operator.ts";
import { s3Bucket, s3Region } from "../contracts/s3.ts";
import { blockKitResponsesSchema } from "../events/block-kit.ts";
import { operationName } from "../extensions/provider.ts";
import type { FieldError } from "../platform/errors.ts";
import { fieldErrorOptions, fieldErrors } from "../platform/validation.ts";
import { normalizeApiHost } from "./hosts.ts";
import { validateSalesforceIdentity } from "./salesforce-identity.ts";
import type { ConnectionDefinition, Definition, DefinitionWrite } from "./types.ts";

export { normalizeApiHost } from "./hosts.ts";
export type DefinitionInput = Definition;
const text = z.string().min(1).max(2000);
const secret = z
  .string()
  .min(1)
  .refine((s) => Buffer.byteLength(s, "utf8") <= 65536, "max-bytes:65536");
const selector = z
  .array(
    z
      .string()
      .min(1)
      .max(128)
      .refine((s) => !["__proto__", "prototype", "constructor"].includes(s), "own-property"),
  )
  .min(1)
  .max(8);
const selectors = z.array(selector).min(1).max(4);
const predicate = z.union([
  z.strictObject({ path: selector, oneOf: z.array(z.string().min(1).max(2000)).min(1).max(32) }),
  z.strictObject({
    path: selector,
    equals: z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]),
  }),
  z.strictObject({ path: selector, exists: z.boolean() }),
]);
const rules = z.strictObject({
  successStatuses: z.array(z.number().int().min(200).max(299)).min(1).max(100),
  success: z.array(predicate).max(8).optional(),
  failure: z.array(predicate).max(8).optional(),
  rejectedGrant: z.array(predicate).max(8).optional(),
});
const response = z.strictObject({
  format: z.enum(["json", "form"]),
  rules,
  mapping: z
    .strictObject({
      accessToken: selector,
      refreshToken: selector.optional(),
      expiresIn: selector.optional(),
      expiresAt: selector.optional(),
      scope: selector.optional(),
      scopeSeparator: z.string().min(1).max(8).optional(),
      accountId: selectors.optional(),
      accountName: selectors.optional(),
    })
    .refine((m) => !(m.expiresAt && m.expiresIn), "Choose one expiry mapping"),
});
const https = text
  .refine((value) => {
    try {
      const u = new URL(value);
      return (
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        !u.hash &&
        !u.hostname.includes("*")
      );
    } catch {
      return false;
    }
  }, "https-url")
  .transform((s) => new URL(s).href);
const header = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
const headerValue = z
  .string()
  .max(200)
  .refine((s) => !/[\r\n\0]/.test(s), "header-safe");
const jwt = z.strictObject({
  algorithm: z.enum(["RS256", "ES256"]),
  issuer: z.union([text, z.strictObject({ credential: z.literal("issuer") })]),
  subject: z
    .union([text, z.strictObject({ credential: z.enum(["subject", "issuer"]) })])
    .optional(),
  audience: z.union([text, z.strictObject({ source: z.literal("selectedOrigin") })]),
  scope: z.strictObject({ source: z.literal("scopes"), separator: z.enum([" ", ","]) }).optional(),
  keyId: z
    .union([
      text,
      z.strictObject({ credential: z.literal("keyId"), required: z.boolean().optional() }),
    ])
    .optional(),
  ttlSeconds: z.number().int().min(1).max(3600),
});
const clientAuthentication = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("none"), clientId: text.optional() }),
  z.strictObject({ method: z.literal("client_secret_basic"), clientId: text }),
  z.strictObject({ method: z.literal("client_secret_post"), clientId: text }),
  z.strictObject({ method: z.literal("private_key_jwt"), clientId: text, jwt }),
]);
const ownedParameters = new Set([
  "grant_type",
  "state",
  "code",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "code_verifier",
  "assertion",
  "client_assertion",
  "client_assertion_type",
  "client_id",
  "client_secret",
  "response_type",
  "refresh_token",
]);
const scopeParameter = z.strictObject({
  name: text.refine((name) => !ownedParameters.has(name), "unreserved-parameter"),
  separator: z.enum([" ", ","]),
});
const parameters = z
  .record(text, z.string().max(2000))
  .refine(
    (v) => Object.keys(v).length <= 32 && Object.keys(v).every((k) => !ownedParameters.has(k)),
    "literal-parameters:bounded-unreserved",
  );
const authentication = z
  .discriminatedUnion("method", [
    z.strictObject({
      method: z.literal("authorization_code"),
      authorizationEndpoint: https,
      ebayRuName: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,255}$/)
        .optional(),
      tokenEndpoint: https,
      refreshEndpoint: https.optional(),
      refreshRedirectUri: z.boolean().optional(),
      tokenRequestFormat: z.enum(["form", "json"]).optional(),
      clientAuthentication,
      pkce: z.enum(["S256", "none"]),
      scopeParameter,
      authorizeParameters: parameters.optional(),
      tokenParameters: parameters.optional(),
      refreshParameters: parameters.optional(),
      response,
      refreshResponse: response.optional(),
    }),
    z.strictObject({
      method: z.literal("client_credentials"),
      tokenRequestFormat: z
        .enum(["form", "marketo-identity", "domo-identity", "sfmc-identity"])
        .optional(),
      tokenEndpoint: https,
      clientAuthentication,
      scopeParameter,
      tokenParameters: parameters.optional(),
      response,
    }),
    z.strictObject({
      method: z.literal("jwt_bearer"),
      dataCloudExchange: z.strictObject({ salesforceOrigin: text }).optional(),
      tokenEndpoint: https,
      clientAuthentication,
      jwt,
      tokenParameters: parameters.optional(),
      response,
    }),
    z.strictObject({
      method: z.literal("signed_jwt_exchange"),
      tokenEndpoint: https,
      jwt: jwt.extend({
        audience: text.optional(),
        backdateSeconds: z.int().min(0).max(300).optional(),
      }),
      response: response.refine(
        (r) => Boolean(r.mapping.expiresAt),
        "Map the absolute token expiry",
      ),
    }),
    z.strictObject({ method: z.literal("signed_jwt_direct"), jwt }),
    z.strictObject({
      method: z.literal("tableau_pat"),
      apiVersion: z.string().regex(/^\d{1,2}\.\d{1,3}$/),
      siteContentUrl: z
        .string()
        .max(255)
        .refine((value) => !/[\/\\?#\x00-\x1f\x7f]/u.test(value), "site-content-url"),
      siteId: z.guid().transform((value) => value.toLowerCase()),
      sessionCacheSeconds: z.int().min(120).max(14400).default(1800),
    }),
    z.strictObject({ method: z.literal("static") }),
    z.strictObject({ method: z.literal("none") }),
  ])
  .superRefine((a, ctx) => {
    const issue = (path: string[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    if (a.method === "jwt_bearer" && typeof a.jwt.audience !== "string")
      issue(["jwt", "audience"], "literal-audience");
    if ("clientAuthentication" in a) {
      const c = a.clientAuthentication;
      if (a.method === "authorization_code" && !c.clientId)
        issue(["clientAuthentication", "clientId"], "required");
      if (
        c.method === "private_key_jwt" &&
        [c.jwt.issuer, c.jwt.subject, c.jwt.audience, c.jwt.keyId].some(
          (v) => v !== undefined && typeof v !== "string",
        )
      )
        issue(["clientAuthentication", "jwt"], "literal-client-claims");
      if (c.method === "private_key_jwt") {
        if (c.jwt.issuer !== c.clientId)
          issue(["clientAuthentication", "jwt", "issuer"], "client-id-match");
        if (c.jwt.subject !== undefined && c.jwt.subject !== c.clientId)
          issue(["clientAuthentication", "jwt", "subject"], "client-id-match");
      }
    }
  });
const requestValue = z.union([
  z.strictObject({ literal: z.string().max(2000) }),
  z.strictObject({ source: z.enum(["accessToken", "refreshToken", "clientId"]) }),
]);
const requestFields = {
  url: https,
  method: z.enum(["GET", "POST", "DELETE"]),
  credential: z.enum(["none", "accessToken"]),
  parameters: z
    .record(text, requestValue)
    .refine((v) => Object.keys(v).length <= 32, "max:32")
    .optional(),
  encoding: z.enum(["query", "form", "json"]),
  response: rules,
};
const protocolRequest = z
  .strictObject(requestFields)
  .refine((r) => r.method !== "GET" || r.encoding === "query", "get-query-only");
const accountLookup = z
  .strictObject({ ...requestFields, id: selectors, name: selectors.optional() })
  .refine((r) => r.method !== "GET" || r.encoding === "query", "get-query-only");
const eventValue = z.union([
  z.strictObject({ json: selector }),
  z.strictObject({ header }),
  z.strictObject({ literal: text }),
]);
const eventFields = z
  .record(
    z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
      .refine((s) => s !== "constructor" && s !== "prototype"),
    selector,
  )
  .refine(
    (fields) => Object.keys(fields).length > 0 && Object.keys(fields).length <= 32,
    "select:1-32-fields",
  );

export const webhookSchema = z
  .strictObject({
    verification: z.discriminatedUnion("kind", [
      z
        .strictObject({
          kind: z.literal("hmac"),
          algorithm: z.literal("sha256"),
          form: z
            .strictObject({
              blockKit: blockKitResponsesSchema.optional(),
              jsonParameter: z
                .string()
                .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
                .optional(),
              when: predicate.optional(),
              fields: eventFields,
            })
            .optional(),
          header,
          prefix: headerValue,
          encoding: z.enum(["hex", "base64"]),
          bodyTimestamp: z
            .strictObject({
              path: selector,
              unit: z.enum(["seconds", "milliseconds"]),
              toleranceSeconds: z.int().min(1).max(3600),
            })
            .optional(),
          timestamp: z
            .strictObject({ header, toleranceSeconds: z.number().int().min(1).max(3600) })
            .optional(),
          parts: z
            .array(
              z.union([
                z.strictObject({ literal: z.string().max(256) }),
                z.strictObject({ timestamp: z.literal(true) }),
                z.strictObject({ rawBody: z.literal(true) }),
              ]),
            )
            .min(1)
            .max(5),
        })
        .superRefine((v, ctx) => {
          if (
            v.form?.blockKit &&
            (v.form.jsonParameter !== "payload" ||
              v.header.toLowerCase() !== "x-slack-signature" ||
              v.prefix !== "v0=" ||
              v.encoding !== "hex" ||
              v.timestamp?.header.toLowerCase() !== "x-slack-request-timestamp" ||
              v.timestamp.toleranceSeconds > 300 ||
              !isDeepStrictEqual(v.parts, [
                { literal: "v0:" },
                { timestamp: true },
                { literal: ":" },
                { rawBody: true },
              ]))
          ) {
            ctx.addIssue({
              code: "custom",
              path: ["form", "blockKit"],
              message: "slack-v0-signed-payload-required",
            });
          }
          if (v.bodyTimestamp && (v.form || !v.parts.some((p) => "rawBody" in p)))
            ctx.addIssue({
              code: "custom",
              path: ["bodyTimestamp"],
              message: "signed-json-body-required",
            });
          if (v.parts.some((p) => "timestamp" in p) && !v.timestamp)
            ctx.addIssue({
              code: "custom",
              path: ["timestamp"],
              message: "timestamp-header-required",
            });
        }),
      z.strictObject({
        kind: z.literal("compound-hmac"),
        header,
        timestampKey: text,
        signatureKey: text,
        separator: z.string().min(1).max(8),
        algorithm: z.literal("sha256"),
        encoding: z.literal("hex"),
        toleranceSeconds: z.number().int().min(1).max(3600),
      }),
      z.strictObject({ kind: z.literal("body-secret"), batch: selector, secret: selector }),
      z.strictObject({
        kind: z.literal("http-basic"),
        username: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
      }),
    ]),
    handshake: z
      .discriminatedUnion("kind", [
        z
          .strictObject({
            kind: z.literal("verified-json-echo"),
            when: predicate,
            value: selector,
            response: z.enum(["json", "text"]),
            responseKey: text.optional(),
          })
          .refine((v) => v.response !== "json" || v.responseKey !== undefined, "json-response-key"),
        z.strictObject({
          kind: z.literal("query-echo"),
          parameter: text,
          response: z.literal("text"),
        }),
      ])
      .optional(),
    event: z.strictObject({
      batch: selector.optional(),
      id: eventValue.optional(),
      type: eventValue,
      account: z.array(eventValue).min(1).max(4),
      payload: z.union([selector, z.strictObject({ fields: eventFields })]).optional(),
      omit: z.array(selector).max(8).optional(),
    }),
  })
  .superRefine((v, ctx) => {
    if (v.verification.kind === "hmac" && v.verification.form?.blockKit && v.handshake)
      ctx.addIssue({
        code: "custom",
        path: ["handshake"],
        message: "block-kit-replies-require-verified-form",
      });
    if (v.verification.kind !== "http-basic") return;
    if (v.handshake)
      ctx.addIssue({
        code: "custom",
        path: ["handshake"],
        message: "basic-webhooks-have-no-unsigned-handshake",
      });
    const values = [v.event.id, v.event.type, ...v.event.account];
    if (
      values.some(
        (value) => value && "header" in value && /^(?:proxy-)?authorization$/i.test(value.header),
      )
    )
      ctx.addIssue({
        code: "custom",
        path: ["event"],
        message: "credential-headers-cannot-be-event-values",
      });
  });
const credentialHeader = header.refine(
  (s) =>
    ![
      "host",
      "connection",
      "keep-alive",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
      "content-length",
    ].includes(s.toLowerCase()) && !/^(tableau-service-|proxy-)/i.test(s),
  "credential-header",
);
const awsRegion = z
  .string()
  .max(32)
  .regex(/^[a-z]{2}(?:-[a-z][a-z0-9]*)+-[1-9][0-9]*$/);
const placement = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("aws-bedrock-model"),
    region: bedrockRegion,
    modelId: bedrockModelId,
  }),
  z.strictObject({
    kind: z.literal("aws-s3-read"),
    region: s3Region,
    bucket: s3Bucket,
  }),
  z.strictObject({ kind: z.literal("webhook-url") }),
  z.strictObject({ kind: z.literal("meta-app-secret-proof") }),
  z.strictObject({
    kind: z.literal("plaid-item"),
    clientId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  }),
  z.strictObject({
    kind: z.literal("aws-sigv4"),
    service: z.enum(AWS_JSON_SERVICES),
    region: awsRegion,
  }),
  z.strictObject({ kind: z.literal("bearer") }),
  z.strictObject({
    kind: z.literal("bearer-client-id"),
    name: credentialHeader.refine(
      (v) => v.toLowerCase() !== "authorization",
      "distinct-client-id-header",
    ),
  }),
  z.strictObject({ kind: z.literal("basic") }),
  z.strictObject({ kind: z.literal("basic-api-key") }),
  z
    .strictObject({
      kind: z.literal("header-pair"),
      usernameHeader: credentialHeader,
      passwordHeader: credentialHeader,
    })
    .refine(
      (p) => p.usernameHeader.toLowerCase() !== p.passwordHeader.toLowerCase(),
      "distinct-credential-headers",
    ),
  z.strictObject({ kind: z.literal("query"), name: text }),
  z.strictObject({
    kind: z.literal("header"),
    name: credentialHeader,
    prefix: headerValue.optional(),
  }),
]);
export const tokenCredentialSchema = z.strictObject({ kind: z.literal("token"), value: secret });
export const basicCredentialSchema = z.strictObject({
  kind: z.literal("basic"),
  username: secret.refine((s) => !/[:\r\n]/.test(s), "basic-username"),
  password: secret.refine((s) => !/[\r\n]/.test(s), "basic-password"),
});
export const jwtCredentialSchema = z.strictObject({
  kind: z.literal("jwt"),
  privateKey: secret,
  issuer: text,
  subject: text.optional(),
  keyId: text.optional(),
});
export const importCredentialSchema = z.strictObject({ kind: z.literal("import"), value: secret });
const awsCredentialFields = z.strictObject({
  kind: z.literal("aws"),
  accessKeyId: z.string().regex(/^[A-Z0-9]{16,128}$/),
  secretAccessKey: z
    .string()
    .min(16)
    .max(256)
    .regex(/^[A-Za-z0-9/+=]+$/),
  sessionToken: z
    .string()
    .min(1)
    .max(16384)
    .regex(/^[A-Za-z0-9/+=_-]+$/)
    .optional(),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});
const awsTemporaryFields = awsCredentialFields
  .pick({ sessionToken: true, expiresAt: true })
  .strip();
export const awsCredentialSchema = awsCredentialFields.refine(
  (v) => Boolean(v.sessionToken) === Boolean(v.expiresAt),
  {
    error: "Temporary AWS credentials require a session token and expiry",
    when: ({ value, issues }) => !issues.length || awsTemporaryFields.safeParse(value).success,
  },
);
export const credentialSchema = z.discriminatedUnion("kind", [
  awsCredentialSchema,
  z.strictObject({ kind: z.literal("tableau-pat"), name: text, secret }),
  tokenCredentialSchema,
  basicCredentialSchema,
  jwtCredentialSchema,
  importCredentialSchema,
]);
export const secretWritesSchema = z.strictObject({
  clientSecret: secret.nullable().optional(),
  signingSecret: secret.nullable().optional(),
  signingPrivateKey: secret.nullable().optional(),
});
const operationBindingNameSchema = z.string().regex(operationName);
const operationBindingSchema = z.strictObject({
  enabled: z.boolean(),
  contractMajor: z.number().int().positive(),
  options: z.record(z.string(), z.json()),
});
const operationBindingsSchema = z
  .record(operationBindingNameSchema, operationBindingSchema)
  .default({});

const definitionSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  displayName: z
    .string()
    .min(1)
    .max(200)
    .refine((s) => !/[\x00-\x1f\x7f]/.test(s), "display-name"),
  ownership: z.enum(["shared", "personal"]),
  apiHosts: z
    .array(
      z
        .string()
        .refine((v) => normalizeApiHost(v) !== undefined, "https-base-url")
        .transform((v) => normalizeApiHost(v) as string),
    )
    .min(1)
    .max(50)
    .refine((v) => new Set(v).size === v.length, "unique"),
  credentialPlacement: placement.default({ kind: "bearer" }),
  authentication,
  audience: z.array(z.string()).max(1000),
  scopes: z
    .array(
      z
        .string()
        .min(1)
        .max(500)
        .regex(/^[\x21-\x7e]+$/),
    )
    .max(100)
    .default([]),
  reauthorizationInterval: z
    .number()
    .int()
    .min(60)
    .max(10 * 365 * 86400)
    .optional(),
  privateHosts: z.boolean().default(false),
  enabled: z.boolean().default(true),
  accountLookup: accountLookup.optional(),
  revocation: protocolRequest.optional(),
  webhook: webhookSchema.optional(),
  operations: operationBindingsSchema,
  credentialImport: z
    .strictObject({
      format: z.literal("json"),
      fields: z.strictObject({
        privateKey: selector,
        issuer: selector,
        subject: selector.optional(),
        keyId: selector.optional(),
      }),
      tokenEndpoint: selector.optional(),
    })
    .optional(),
});
/** Catalog defaults use the same field schemas; incomplete top-level setup stays editable. */
export type ParsedDefinition = z.output<typeof definitionSchema>;
export const definitionTemplateSchema = definitionSchema.omit({ operations: true }).partial();
export const IN_PLACE_FIELDS = new Set([
  "displayName",
  "scopes",
  "audience",
  "reauthorizationInterval",
  "enabled",
  "operations",
  "secrets",
  "credential",
  "expectedVersion",
]);
export function unknownKeyErrors(
  input: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): FieldError[] {
  return Object.keys(input)
    .filter((k) => !allowed.has(k))
    .map((k) => ({
      path: k,
      rule: k in definitionSchema.shape ? "requires-redefine" : "unknown-field",
    }));
}
function definitionField<K extends keyof typeof definitionSchema.shape>(
  key: K,
  input: Record<string, unknown>,
  full: ParsedDefinition | undefined,
): z.ZodSafeParseResult<Definition[K]> {
  if (full) return { success: true, data: full[key] as Definition[K] };
  return definitionSchema.shape[key].safeParse(input[key]) as z.ZodSafeParseResult<Definition[K]>;
}

function definitionChecks(
  raw: unknown,
  full: ParsedDefinition | undefined,
  protocolWrite: boolean,
) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const operations = full
    ? { success: true as const, data: full.operations }
    : operationBindingsSchema.safeParse(input.operations);
  const bindings = operations.success ? operations.data : {};
  if (
    !operations.success &&
    input.operations &&
    typeof input.operations === "object" &&
    !Array.isArray(input.operations)
  ) {
    for (const [name, value] of Object.entries(input.operations)) {
      const key = operationBindingNameSchema.safeParse(name);
      const binding = operationBindingSchema.safeParse(value);
      if (key.success && binding.success) bindings[key.data] = binding.data;
    }
  }
  const auth = definitionField("authentication", input, full);
  const imported = definitionField("credentialImport", input, full);
  return {
    authentication: auth,
    authenticationInputs: authenticationRuleInputs(raw, auth.success ? auth.data : undefined),
    credentialImportInputs: importSelectorChecks(raw, imported),
    protocolWrite,
    credentialPlacement: definitionField("credentialPlacement", input, full),
    apiHosts: definitionField("apiHosts", input, full),
    ownership: definitionField("ownership", input, full),
    credentialImport: imported,
    webhook: definitionField("webhook", input, full),
    scopes: definitionField("scopes", input, full),
    privateHosts: definitionField("privateHosts", input, full),
    accountLookup: definitionField("accountLookup", input, full),
    revocation: definitionField("revocation", input, full),
    audience: definitionField("audience", input, full),
    operations,
    bindings,
  };
}
export type DefinitionChecks = NonNullable<ReturnType<typeof definitionChecks>>;

type JwtAuthenticationClaims = Extract<Definition["authentication"], { jwt: unknown }>["jwt"];

function usesImportTokenEndpoint(method: Definition["authentication"]["method"]) {
  return method === "jwt_bearer" || method === "signed_jwt_exchange";
}

function authenticationRuleInputs(
  rawDefinition: unknown,
  full: Definition["authentication"] | undefined,
) {
  if (full)
    return {
      method: full.method,
      claims: "jwt" in full ? full.jwt : undefined,
      importTokenEndpoint:
        usesImportTokenEndpoint(full.method) && "tokenEndpoint" in full
          ? { success: true as const, data: full.tokenEndpoint }
          : undefined,
    };
  if (!rawDefinition || typeof rawDefinition !== "object" || Array.isArray(rawDefinition))
    return undefined;
  const raw = (rawDefinition as Record<string, unknown>).authentication;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  for (const variant of authentication.options) {
    const method = variant.shape.method.safeParse(input.method);
    if (!method.success) continue;
    const claims = "jwt" in variant.shape ? variant.shape.jwt.safeParse(input.jwt) : undefined;
    return {
      method: method.data,
      claims: claims?.success ? (claims.data as JwtAuthenticationClaims) : undefined,
      importTokenEndpoint:
        usesImportTokenEndpoint(method.data) && "tokenEndpoint" in variant.shape
          ? variant.shape.tokenEndpoint.safeParse(input.tokenEndpoint)
          : undefined,
    };
  }
  return undefined;
}

function importSelectorChecks(
  rawDefinition: unknown,
  checked: z.ZodSafeParseResult<Definition["credentialImport"]> | undefined,
) {
  if (checked?.success) {
    if (!checked.data) return undefined;
    return {
      format: { success: true as const, data: checked.data.format },
      fields: {
        privateKey: { success: true as const, data: checked.data.fields.privateKey },
        issuer: { success: true as const, data: checked.data.fields.issuer },
        subject: { success: true as const, data: checked.data.fields.subject },
        keyId: { success: true as const, data: checked.data.fields.keyId },
      },
      tokenEndpoint: { success: true as const, data: checked.data.tokenEndpoint },
    };
  }
  if (!rawDefinition || typeof rawDefinition !== "object" || Array.isArray(rawDefinition))
    return undefined;
  const raw = (rawDefinition as Record<string, unknown>).credentialImport;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const schema = definitionSchema.shape.credentialImport.unwrap();
  const format = schema.shape.format.safeParse(input.format);
  const fields =
    format.success &&
    input.fields &&
    typeof input.fields === "object" &&
    !Array.isArray(input.fields)
      ? (input.fields as Record<string, unknown>)
      : undefined;
  return {
    format,
    fields: fields
      ? {
          privateKey: schema.shape.fields.shape.privateKey.safeParse(fields.privateKey),
          issuer: schema.shape.fields.shape.issuer.safeParse(fields.issuer),
          subject: schema.shape.fields.shape.subject.safeParse(fields.subject),
          keyId: schema.shape.fields.shape.keyId.safeParse(fields.keyId),
        }
      : undefined,
    tokenEndpoint: schema.shape.tokenEndpoint.safeParse(input.tokenEndpoint),
  };
}

export type CredentialChecks = Pick<
  DefinitionChecks,
  | "authentication"
  | "authenticationInputs"
  | "credentialPlacement"
  | "apiHosts"
  | "credentialImport"
  | "credentialImportInputs"
  | "ownership"
  | "protocolWrite"
>;

/** Existing definitions retain input diagnostics when an old optional mapping is absent. */
export function existingCredentialChecks(definition: Definition): CredentialChecks {
  const imported = { success: true as const, data: definition.credentialImport };
  return {
    authentication: { success: true, data: definition.authentication },
    authenticationInputs: authenticationRuleInputs(undefined, definition.authentication),
    credentialPlacement: { success: true, data: definition.credentialPlacement },
    apiHosts: { success: true, data: definition.apiHosts },
    credentialImport: imported,
    credentialImportInputs: importSelectorChecks(undefined, imported),
    ownership: { success: true, data: definition.ownership },
    protocolWrite: false,
  };
}

export function validateDefinition(
  raw: unknown,
  context: { siteIds: ReadonlySet<string>; protocolWrite?: boolean },
): {
  definition: DefinitionInput | undefined;
  checks: DefinitionChecks | undefined;
  errors: FieldError[];
} {
  const parsed = definitionSchema.safeParse(raw, fieldErrorOptions);
  const checks = definitionChecks(
    raw,
    parsed.success ? parsed.data : undefined,
    context.protocolWrite !== false,
  );
  const errors = parsed.success ? [] : fieldErrors(parsed.error);
  if (checks?.audience.success) {
    checks.audience.data.forEach((id, i) => {
      if (!context.siteIds.has(id)) errors.push({ path: `audience.${i}`, rule: "trusted-site" });
    });
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const audience = (raw as Record<string, unknown>).audience;
    if (Array.isArray(audience))
      audience.forEach((value, i) => {
        const site = definitionSchema.shape.audience.element.safeParse(value);
        if (site.success && !context.siteIds.has(site.data))
          errors.push({ path: `audience.${i}`, rule: "trusted-site" });
      });
  }
  const a = checks?.authentication.success ? checks.authentication.data : undefined;
  const p = checks?.credentialPlacement.success ? checks.credentialPlacement.data : undefined;
  const hosts = checks?.apiHosts.success ? checks.apiHosts.data : undefined;
  const ownership = checks?.ownership.success ? checks.ownership.data : undefined;
  const scopes = checks?.scopes.success ? checks.scopes.data : undefined;
  const privateHosts = checks?.privateHosts.success ? checks.privateHosts.data : undefined;
  const accountLookup = checks?.accountLookup.success ? checks.accountLookup.data : undefined;
  const revocation = checks?.revocation.success ? checks.revocation.data : undefined;
  const credentialImport = checks?.credentialImport.success
    ? checks.credentialImport.data
    : undefined;
  const ruleInputs = checks?.authenticationInputs;
  if (ruleInputs?.method === "client_credentials" && ownership && ownership !== "shared")
    errors.push({ path: "ownership", rule: "client-credentials-shared-only" });
  validateSalesforceIdentity(
    {
      ...(a ? { authentication: a } : {}),
      ...(p ? { credentialPlacement: p } : {}),
      ...(hosts ? { apiHosts: hosts } : {}),
      ...(ownership ? { ownership } : {}),
      ...(scopes ? { scopes } : {}),
      ...(privateHosts !== undefined ? { privateHosts } : {}),
      ...(accountLookup ? { accountLookup } : {}),
      ...(revocation ? { revocation } : {}),
    },
    errors,
  );
  if (a?.method === "authorization_code" && a.ebayRuName) {
    const sandbox = a.authorizationEndpoint === "https://auth.sandbox.ebay.com/oauth2/authorize";
    const domain = sandbox ? "sandbox.ebay.com" : "ebay.com";
    if (
      a.authorizationEndpoint !== `https://auth.${domain}/oauth2/authorize` ||
      a.tokenEndpoint !== `https://api.${domain}/identity/v1/oauth2/token` ||
      (a.refreshEndpoint && a.refreshEndpoint !== a.tokenEndpoint) ||
      hosts?.some(
        (h) => !["api", "apiz"].some((sub) => new URL(h).origin === `https://${sub}.${domain}`),
      ) ||
      privateHosts
    )
      errors.push({ path: "authentication.ebayRuName", rule: "same-ebay-environment" });
    if (
      (p && p.kind !== "bearer") ||
      a.clientAuthentication.method !== "client_secret_basic" ||
      a.pkce !== "none" ||
      a.refreshRedirectUri ||
      a.tokenRequestFormat === "json" ||
      a.scopeParameter.name !== "scope" ||
      a.scopeParameter.separator !== " " ||
      accountLookup ||
      revocation
    )
      errors.push({ path: "authentication", rule: "ebay-native-authorization-code" });
  }
  if (
    a?.method === "client_credentials" &&
    (a.tokenRequestFormat === "marketo-identity" || a.tokenRequestFormat === "domo-identity")
  ) {
    const marketo = a.tokenRequestFormat === "marketo-identity";
    const origin = new URL(a.tokenEndpoint).origin;
    const exactIdentity = marketo
      ? marketoInstanceOrigin.safeParse(origin).success &&
        a.tokenEndpoint === origin + "/identity/oauth/token"
      : a.tokenEndpoint === "https://api.domo.com/oauth/token";
    const base = marketo ? origin + "/rest" : "https://api.domo.com/v1/datasets";
    if (!exactIdentity || (hosts && (hosts.length !== 1 || hosts[0] !== base)) || privateHosts)
      errors.push({
        path: "authentication.tokenEndpoint",
        rule: marketo
          ? "exact-marketo-identity-and-rest-instance"
          : "exact-domo-identity-and-datasets",
      });
    if (
      a.clientAuthentication.method !== (marketo ? "client_secret_post" : "client_secret_basic") ||
      (p && p.kind !== "bearer") ||
      (scopes && (marketo ? scopes.length !== 0 : !isDeepStrictEqual(scopes, ["data"]))) ||
      (!marketo && a.scopeParameter.name !== "scope") ||
      Object.keys(a.tokenParameters ?? {}).length ||
      accountLookup ||
      revocation
    )
      errors.push({
        path: "authentication",
        rule: marketo ? "marketo-custom-service-credentials" : "domo-dataset-client-credentials",
      });
    if (
      a.response.format !== "json" ||
      !isDeepStrictEqual(a.response.mapping, {
        accessToken: ["access_token"],
        expiresIn: ["expires_in"],
      }) ||
      !isDeepStrictEqual(a.response.rules.successStatuses, [200])
    )
      errors.push({ path: "authentication.response", rule: "expiring-service-bearer" });
  }
  if (p?.kind === "plaid-item") {
    if (
      (a && a.method !== "static") ||
      scopes?.length ||
      privateHosts ||
      accountLookup ||
      revocation
    )
      errors.push({ path: "authentication", rule: "static-plaid-item-read-credentials" });
    if (
      hosts &&
      (hosts.length !== 1 ||
        !["https://sandbox.plaid.com", "https://production.plaid.com"].includes(hosts[0]!))
    )
      errors.push({ path: "apiHosts", rule: "one-exact-plaid-environment" });
  }
  if (p?.kind === "meta-app-secret-proof") {
    if (a && a.method !== "static")
      errors.push({ path: "authentication.method", rule: "static-meta-access-token" });
    if (
      hosts &&
      (hosts.length !== 1 ||
        !/^https:\/\/graph\.facebook\.com\/v[1-9][0-9]{0,2}\.[0-9]{1,2}$/.test(hosts[0]!))
    )
      errors.push({ path: "apiHosts", rule: "versioned-meta-graph-base" });
    if (accountLookup || revocation)
      errors.push({ path: "credentialPlacement", rule: "meta-proof-has-no-credential-callbacks" });
  }
  if (p?.kind === "bearer-client-id") {
    if (
      a &&
      (!("clientAuthentication" in a) ||
        !a.clientAuthentication.clientId ||
        !/^[\x21-\x7e]+$/.test(a.clientAuthentication.clientId))
    )
      errors.push({
        path: "authentication.clientAuthentication.clientId",
        rule: "header-safe-oauth-client-id",
      });
    if (hosts && (hosts.length !== 1 || hosts[0]!.includes("*")))
      errors.push({ path: "apiHosts", rule: "one-concrete-api-base" });
  }
  if (a?.method === "tableau_pat") {
    if (hosts) {
      const base = new URL(hosts[0]!);
      if (
        hosts.length !== 1 ||
        base.hostname.includes("*") ||
        base.pathname !== `/api/${a.apiVersion}/sites/${a.siteId}`
      )
        errors.push({ path: "apiHosts", rule: "exact-tableau-site-base" });
    }
    if (p && (p.kind !== "header" || p.name.toLowerCase() !== "x-tableau-auth" || p.prefix))
      errors.push({ path: "credentialPlacement", rule: "tableau-session-header" });
    if (scopes?.length) errors.push({ path: "scopes", rule: "tableau-pat-site-permissions" });
    if (revocation || accountLookup)
      errors.push({ path: "authentication", rule: "tableau-managed-session" });
  }
  if (p?.kind === "aws-sigv4" || p?.kind === "aws-bedrock-model" || p?.kind === "aws-s3-read") {
    const { region } = p;
    const service =
      p.kind === "aws-s3-read"
        ? "s3"
        : p.kind === "aws-bedrock-model"
          ? "bedrock-runtime"
          : p.service;
    const host = p.kind === "aws-s3-read" ? `${p.bucket}.s3` : service;
    if (a && a.method !== "static")
      errors.push({ path: "authentication.method", rule: "static-aws-signing-only" });
    if (service === "ce" && region !== "us-east-1")
      errors.push({ path: "credentialPlacement.region", rule: "cost-explorer-region" });
    if (hosts && (hosts.length !== 1 || hosts[0] !== `https://${host}.${region}.amazonaws.com`))
      errors.push({ path: "apiHosts", rule: "exact-aws-signing-origin" });
    if (accountLookup || revocation)
      errors.push({ path: "credentialPlacement", rule: "aws-signing-has-no-credential-callbacks" });
  }
  if (p?.kind === "webhook-url") {
    if (a && a.method !== "static")
      errors.push({ path: "credentialPlacement", rule: "static-webhook-only" });
    if (hosts && (hosts.length !== 1 || hosts[0]!.includes("*")))
      errors.push({ path: "apiHosts", rule: "one-exact-webhook-base" });
    if (accountLookup || revocation)
      errors.push({ path: "credentialPlacement", rule: "webhook-has-no-credential-callbacks" });
  }
  if ((p?.kind === "basic" || p?.kind === "basic-api-key") && a && a.method !== "static")
    errors.push({ path: "credentialPlacement", rule: "static-basic-only" });
  if (p?.kind === "header-pair" && a && a.method !== "static")
    errors.push({ path: "credentialPlacement", rule: "static-header-pair-only" });
  if (credentialImport && a) {
    if (!["jwt_bearer", "signed_jwt_exchange", "signed_jwt_direct"].includes(a.method))
      errors.push({ path: "credentialImport", rule: "jwt-method-only" });
  }
  const importSelector = checks?.credentialImportInputs?.tokenEndpoint;
  if (
    importSelector?.success &&
    importSelector.data &&
    ruleInputs &&
    !ruleInputs.importTokenEndpoint
  )
    errors.push({ path: "credentialImport.tokenEndpoint", rule: "token-endpoint-required" });
  const claims = ruleInputs?.claims;
  if (context.protocolWrite !== false && claims) {
    const requiredSubject =
      typeof claims.subject === "object" && claims.subject.credential === "subject";
    const requiredKeyId = requiresCredentialKeyId(claims);
    if (requiredSubject || requiredKeyId) {
      const selectors = checks?.credentialImportInputs?.fields;
      if (requiredSubject && selectors?.subject.success && !selectors.subject.data)
        errors.push({ path: "credentialImport.fields.subject", rule: "required" });
      if (requiredKeyId && selectors?.keyId.success && !selectors.keyId.data)
        errors.push({ path: "credentialImport.fields.keyId", rule: "required" });
    }
  }
  return { definition: parsed.success ? (parsed.data as Definition) : undefined, checks, errors };
}
export function publicDefinition(d: ConnectionDefinition): Definition {
  const { generation: _g, retired: _r, version: _v, secretGeneration: _s, ...definition } = d;
  return definition;
}
export type ValidatedWrite = Pick<DefinitionWrite, "secrets" | "credential">;
