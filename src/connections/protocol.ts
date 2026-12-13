import { createPrivateKey, type KeyObject, randomUUID, sign } from "node:crypto";
import { validateHeaderValue } from "node:http";
import type { Readable } from "node:stream";
import { z } from "zod";
import {
  requiresCredentialKeyId,
  requiresCredentialPair,
  usesAwsCredentials,
} from "../contracts/operator.ts";
import { type FieldError, invalid, ServiceError } from "../platform/errors.ts";
import type { Outbound } from "../platform/outbound.ts";
import { fieldErrorOptions, fieldErrors } from "../platform/validation.ts";
import type { Account } from "./extensions.ts";
import { webhookPath } from "./placement.ts";
import {
  marketingCloudToken,
  returnedOrigin,
  salesforceCloudToken,
  salesforceCoreToken,
} from "./salesforce-identity.ts";
import { firstText, matches, select } from "./selectors.ts";
import { leaseFor } from "./store.ts";
import type {
  ConnectionDefinition,
  CredentialInput,
  Definition,
  ExchangeJwtClaims,
  JwtClaims,
  ProtocolRequest,
  ResponseRules,
  StoredCredential,
  TokenResponseConfig,
} from "./types.ts";
import { credentialSchema } from "./validation.ts";

export function signingKey(pem: string, algorithm?: JwtClaims["algorithm"]): KeyObject {
  try {
    const key = createPrivateKey(pem);
    const rsa =
      key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
    const ec =
      key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
    if (
      (!algorithm && !rsa && !ec) ||
      (algorithm === "RS256" && !rsa) ||
      (algorithm === "ES256" && !ec)
    )
      throw new Error();
    return key;
  } catch {
    throw invalid([{ path: "privateKey", rule: "supported-signing-key" }]);
  }
}

export function normalizeCredential(
  definition: Pick<Definition, "authentication" | "credentialImport"> &
    Partial<Pick<Definition, "credentialPlacement" | "apiHosts">>,
  raw: unknown,
  now = new Date(),
): Exclude<CredentialInput, { kind: "import" }> {
  const parsed = credentialSchema.safeParse(raw, fieldErrorOptions);
  if (!parsed.success) throw invalid(fieldErrors(parsed.error, "credential"));
  let input = parsed.data;
  if (input.kind === "import") {
    const mapping = definition.credentialImport;
    if (!mapping) throw invalid([{ path: "credential.kind", rule: "import-not-configured" }]);
    let json: unknown;
    try {
      json = JSON.parse(input.value);
    } catch {
      throw invalid([{ path: "credential", rule: "json" }]);
    }
    if (mapping.tokenEndpoint) {
      const endpoint = select(json, mapping.tokenEndpoint);
      let url: URL;
      try {
        url = new URL(typeof endpoint === "string" ? endpoint : "");
      } catch {
        throw invalid([{ path: "credential", rule: "configured-token-endpoint" }]);
      }
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.hash ||
        !("tokenEndpoint" in definition.authentication) ||
        url.href !== definition.authentication.tokenEndpoint
      )
        throw invalid([{ path: "credential", rule: "configured-token-endpoint" }]);
    }
    const fields = Object.fromEntries(
      Object.entries(mapping.fields).map(([key, path]) => [key, select(json, path)]),
    );
    const imported = credentialSchema.safeParse({ kind: "jwt", ...fields });
    if (!imported.success || imported.data.kind !== "jwt")
      throw invalid([{ path: "credential", rule: "import-fields" }]);
    input = imported.data;
  }
  const method = definition.authentication.method;
  if (method === "tableau_pat") {
    if (input.kind !== "tableau-pat")
      throw invalid([{ path: "credential.kind", rule: "tableau-pat" }]);
  } else if (method === "static") {
    const placement = definition.credentialPlacement;
    if (!placement) throw new TypeError("Static credential placement must be validated");
    if (input.kind === "aws" && input.expiresAt && Date.parse(input.expiresAt) <= now.getTime())
      throw invalid([{ path: "credential.expiresAt", rule: "future-aws-expiry" }]);
    const basic = requiresCredentialPair(placement);
    const kind = usesAwsCredentials(placement) ? "aws" : basic ? "basic" : "token";
    if (input.kind !== kind) throw invalid([{ path: "credential.kind", rule: kind }]);
    if (
      input.kind === "token" &&
      placement.kind === "plaid-item" &&
      !/^[\x21-\x7e]{1,4096}$/.test(input.value)
    )
      throw invalid([{ path: "credential.value", rule: "plaid-item-access-token" }]);
    if (
      placement.kind === "basic-api-key" &&
      input.kind === "token" &&
      /[:\x00-\x1f\x7f]/u.test(input.value)
    )
      throw invalid([{ path: "credential.value", rule: "valid-basic-api-key" }]);
    if (placement.kind === "webhook-url" && input.kind === "token") {
      const base = definition.apiHosts?.[0];
      if (!base) throw new TypeError("Webhook credential API hosts must be validated");
      webhookPath(base, input.value);
    }
    if (placement.kind === "header-pair" && input.kind === "basic") {
      for (const key of ["username", "password"] as const) {
        try {
          validateHeaderValue(key, input[key]);
        } catch {
          throw invalid([{ path: `credential.${key}`, rule: "header-safe" }]);
        }
      }
    }
    if (input.kind === "token" && placement.kind !== "query" && /[\r\n\0]/.test(input.value))
      throw invalid([{ path: "credential.value", rule: "header-safe" }]);
  } else if (
    method === "jwt_bearer" ||
    method === "signed_jwt_exchange" ||
    method === "signed_jwt_direct"
  ) {
    if (input.kind !== "jwt") throw invalid([{ path: "credential.kind", rule: "jwt" }]);
    const errors: FieldError[] = [];
    try {
      signingKey(input.privateKey, definition.authentication.jwt.algorithm);
    } catch (error) {
      if (!(error instanceof ServiceError) || error.code !== "invalid-request" || !error.fields)
        throw error;
      errors.push(...error.fields);
    }
    if (requiresCredentialKeyId(definition.authentication.jwt) && !input.keyId)
      errors.push({ path: "credential.keyId", rule: "required" });
    const subject = definition.authentication.jwt.subject;
    if (typeof subject === "object" && subject.credential === "subject" && !input.subject)
      errors.push({ path: "credential.subject", rule: "required" });
    if (errors.length) throw invalid(errors);
  } else throw invalid([{ path: "credential", rule: "method-has-no-input-credential" }]);
  return input as Exclude<CredentialInput, { kind: "import" }>;
}

/** Uses the personal-intake owner; absent prerequisites permit shape diagnostics only. */
export function validateCredential(
  definition: Parameters<typeof normalizeCredential>[0] | undefined,
  raw: unknown,
  now = new Date(),
): { credential?: ReturnType<typeof normalizeCredential>; errors: FieldError[] } {
  if (!definition) {
    const parsed = credentialSchema.safeParse(raw, fieldErrorOptions);
    return { errors: parsed.success ? [] : fieldErrors(parsed.error, "credential") };
  }
  try {
    return { credential: normalizeCredential(definition, raw, now), errors: [] };
  } catch (error) {
    if (!(error instanceof ServiceError) || error.code !== "invalid-request" || !error.fields)
      throw error;
    return { errors: error.fields };
  }
}

export function createJwt(
  config: JwtClaims | ExchangeJwtClaims,
  privateKey: string,
  credential: Extract<CredentialInput, { kind: "jwt" }> | undefined,
  scopes: string[],
  selectedOrigin: string | undefined,
  now: Date,
  clientAssertion = false,
): string {
  const field = (
    value: string | { credential: "issuer" | "subject" | "keyId" } | undefined,
  ): string | undefined =>
    typeof value === "string" ? value : value ? credential?.[value.credential] : undefined;
  const issuer = field(config.issuer),
    subject = field(config.subject),
    keyId = field(config.keyId);
  const audience = typeof config.audience === "string" ? config.audience : selectedOrigin;
  if (
    !issuer ||
    (config.audience !== undefined && !audience) ||
    (config.subject !== undefined && !subject) ||
    (requiresCredentialKeyId(config) && !keyId)
  )
    throw new ServiceError(409, "credential-incomplete", "JWT claims need credential metadata", {
      upstream: "not-sent",
    });
  const iat = Math.floor(now.getTime() / 1000);
  const header = { alg: config.algorithm, typ: "JWT", ...(keyId ? { kid: keyId } : {}) };
  const payload = {
    iss: issuer,
    ...(subject ? { sub: subject } : {}),
    ...(audience ? { aud: audience } : {}),
    iat: iat - ("backdateSeconds" in config ? (config.backdateSeconds ?? 0) : 0),
    exp: iat + config.ttlSeconds,
    ...(config.scope ? { scope: scopes.join(config.scope.separator) } : {}),
    ...(clientAssertion ? { jti: randomUUID() } : {}),
  };
  const signingInput = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const signature = sign("sha256", Buffer.from(signingInput), {
    key: signingKey(privateKey, config.algorithm),
    ...(config.algorithm === "ES256" ? { dsaEncoding: "ieee-p1363" as const } : {}),
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

export async function readProtocolBody(body: Readable, format: "json" | "form"): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > 1024 * 1024) {
        body.destroy();
        throw new Error();
      }
      chunks.push(bytes);
    }
  } catch {
    throw new ServiceError(
      502,
      "protocol-response-interrupted",
      "The provider response did not complete",
      { upstream: "may-have-been-sent" },
    );
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(chunks),
    );
    if (format === "json") return JSON.parse(text);
    // URLSearchParams replaces malformed percent-encoded UTF-8. Normalize literal
    // percent signs once so validation and field mapping decode identical text.
    const encoded = text.replace(/%(?![0-9a-f]{2})/gi, "%25");
    for (const component of encoded.split(/[&=]/))
      decodeURIComponent(component.replace(/\+/g, " "));
    const form = new URLSearchParams(encoded);
    return form.size ? Object.fromEntries(form) : null;
  } catch {
    return null;
  }
}
export function responseAccepted(status: number, body: unknown, rules: ResponseRules): boolean {
  return (
    rules.successStatuses.includes(status) &&
    (rules.success ?? []).every((p) => matches(body, p)) &&
    !(rules.failure ?? []).some((p) => matches(body, p))
  );
}
export type TokenReading =
  | {
      kind: "ok";
      credential: StoredCredential;
      account: Account | null;
      scopes: string[] | undefined;
    }
  | { kind: "error"; definitive: boolean; rejectsGrant: boolean };
function grantRejected(status: number, body: unknown, rules: ResponseRules): boolean {
  return (
    body !== null &&
    body !== undefined &&
    status < 500 &&
    status !== 429 &&
    (rules.rejectedGrant ?? []).some((p) => matches(body, p))
  );
}
export type TokenResponse = {
  status: number;
  body: unknown;
  /** Specialized token shape or tenant validation failed independently of response rules. */
  invalidToken?: true;
};
export function readTokens(
  config: TokenResponseConfig,
  response: TokenResponse,
  now: Date,
): TokenReading {
  const { status, body } = response;
  if (response.invalidToken) return { kind: "error", definitive: false, rejectsGrant: false };
  const refused =
    body !== null &&
    body !== undefined &&
    (config.rules.failure ?? []).some((p) => matches(body, p));
  const rejectsGrant = grantRejected(status, body, config.rules);
  if (rejectsGrant || !responseAccepted(status, body, config.rules))
    return {
      kind: "error",
      definitive:
        status < 500 &&
        status !== 429 &&
        ((status >= 400 && status < 500) || refused || rejectsGrant),
      rejectsGrant,
    };
  const m = config.mapping,
    accessToken = select(body, m.accessToken);
  if (
    typeof accessToken !== "string" ||
    !accessToken ||
    /[\r\n\0]/.test(accessToken) ||
    Buffer.byteLength(accessToken) > 65536
  )
    return { kind: "error", definitive: false, rejectsGrant: false };
  const refresh = m.refreshToken ? select(body, m.refreshToken) : undefined;
  if (
    refresh !== undefined &&
    (typeof refresh !== "string" || !refresh || Buffer.byteLength(refresh) > 65536)
  )
    return { kind: "error", definitive: false, rejectsGrant: false };
  const expiry = m.expiresIn ? select(body, m.expiresIn) : undefined;
  const seconds = typeof expiry === "string" || typeof expiry === "number" ? Number(expiry) : NaN;
  let expiresAt = now.getTime() + seconds * 1000;
  if (m.expiresAt) {
    const absolute = select(body, m.expiresAt);
    if (
      !z.iso.datetime({ offset: true }).safeParse(absolute).success ||
      typeof absolute !== "string"
    )
      return { kind: "error", definitive: false, rejectsGrant: false };
    expiresAt = Date.parse(absolute);
    if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime())
      return { kind: "error", definitive: false, rejectsGrant: false };
  }
  if (
    expiry !== undefined &&
    (!Number.isFinite(seconds) ||
      seconds <= 0 ||
      !Number.isSafeInteger(Math.ceil(expiresAt)) ||
      expiresAt > 8.64e15)
  )
    return { kind: "error", definitive: false, rejectsGrant: false };
  const scope = m.scope ? select(body, m.scope) : undefined;
  const account = firstText(body, m.accountId);
  return {
    kind: "ok",
    credential: {
      accessToken,
      ...(typeof refresh === "string" ? { refreshToken: refresh } : {}),
      ...(expiry !== undefined || m.expiresAt
        ? { expiresAt: new Date(expiresAt).toISOString() }
        : {}),
    },
    account: account ? { id: account, name: firstText(body, m.accountName) ?? null } : null,
    scopes:
      typeof scope === "string" ? scope.split(m.scopeSeparator ?? " ").filter(Boolean) : undefined,
  };
}

const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
export type TokenExchange = (outbound: Pick<Outbound, "request">) => Promise<TokenResponse>;

export async function tokenRequest(
  outbound: Pick<Outbound, "request">,
  definition: ConnectionDefinition,
  secrets: { clientSecret?: string | undefined; signingPrivateKey?: string | undefined },
  parameters: Record<string, string>,
  refresh: boolean,
  now: Date,
  signal: AbortSignal,
  saveExchange?: (exchange: TokenExchange) => void,
): Promise<TokenResponse> {
  const auth = definition.authentication;
  if (!("tokenEndpoint" in auth))
    throw new ServiceError(409, "token-not-supported", "This method has no token endpoint", {
      upstream: "not-sent",
    });
  const endpoint =
    refresh && auth.method === "authorization_code"
      ? (auth.refreshEndpoint ?? auth.tokenEndpoint)
      : auth.tokenEndpoint;
  const config =
    refresh && auth.method === "authorization_code"
      ? (auth.refreshResponse ?? auth.response)
      : auth.response;
  const accept =
    config.format === "form" ? "application/x-www-form-urlencoded" : "application/json";
  if (auth.method === "signed_jwt_exchange") {
    if (!parameters.assertion || refresh)
      throw new ServiceError(
        409,
        "credential-incomplete",
        "A signed exchange assertion is required",
        { upstream: "not-sent" },
      );
    const response = await outbound.request(new URL(endpoint), {
      method: "POST",
      headers: [
        ["accept", accept],
        ["user-agent", "Tableau-Data-App-Service"],
        ["authorization", "Bearer " + parameters.assertion],
      ],
      signal,
      privateHosts: definition.privateHosts,
    });
    return {
      status: response.status,
      body: await readProtocolBody(response.body, config.format),
    };
  }
  const body = new URLSearchParams({
    ...auth.tokenParameters,
    ...(refresh && auth.method === "authorization_code" ? auth.refreshParameters : {}),
    ...parameters,
  });
  const sfmc = auth.method === "client_credentials" && auth.tokenRequestFormat === "sfmc-identity";
  const jsonRequest =
    sfmc || (auth.method === "authorization_code" && auth.tokenRequestFormat === "json");
  const headers: [string, string][] = [
    [
      "content-type",
      jsonRequest ? "application/json" : "application/x-www-form-urlencoded;charset=UTF-8",
    ],
    ["accept", accept],
  ];
  const client = auth.clientAuthentication;
  if (client.method === "client_secret_basic" || client.method === "client_secret_post") {
    if (!secrets.clientSecret)
      throw new ServiceError(409, "credential-unavailable", "The client secret is not set", {
        upstream: "not-sent",
      });
    if (client.method === "client_secret_basic")
      headers.push([
        "authorization",
        `Basic ${Buffer.from(`${encode(client.clientId)}:${encode(secrets.clientSecret)}`).toString("base64")}`,
      ]);
    else {
      body.set("client_id", client.clientId);
      body.set("client_secret", secrets.clientSecret);
    }
  } else {
    if (client.clientId) body.set("client_id", client.clientId);
    if (client.method === "private_key_jwt") {
      if (!secrets.signingPrivateKey)
        throw new ServiceError(409, "credential-unavailable", "The client signing key is not set", {
          upstream: "not-sent",
        });
      body.set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
      body.set(
        "client_assertion",
        createJwt(
          { ...client.jwt, issuer: client.clientId, subject: client.clientId },
          secrets.signingPrivateKey,
          undefined,
          definition.scopes,
          undefined,
          now,
          true,
        ),
      );
    }
  }
  const format = auth.method === "client_credentials" ? auth.tokenRequestFormat : undefined;
  const queryGrant = format === "domo-identity" || format === "marketo-identity";
  const url = new URL(endpoint);
  if (queryGrant) url.search = body.toString();
  let encoded: string | null = null;
  if (!queryGrant) {
    if (sfmc)
      encoded = JSON.stringify({
        ...Object.fromEntries(body),
        account_id: Number(body.get("account_id")),
      });
    else encoded = jsonRequest ? JSON.stringify(Object.fromEntries(body)) : body.toString();
  }
  const response = await outbound.request(url, {
    method: format === "domo-identity" ? "GET" : "POST",
    headers: queryGrant ? headers.filter(([key]) => key !== "content-type") : headers,
    body: encoded,
    signal,
    privateHosts: definition.privateHosts,
  });
  const result = await readProtocolBody(response.body, config.format);
  const tokenResponse: TokenResponse = { status: response.status, body: result };
  const coreExchange = auth.method === "jwt_bearer" && auth.dataCloudExchange;
  // Success and missing-field failure predicates describe the final mapped token, not the
  // intermediate core grant. Only a matching field actually returned by core proves refusal.
  const coreRefused =
    coreExchange &&
    (config.rules.failure ?? []).some(
      (predicate) => select(result, predicate.path) !== undefined && matches(result, predicate),
    );
  if (
    grantRejected(response.status, result, config.rules) ||
    (coreExchange
      ? response.status !== 200 || coreRefused
      : !responseAccepted(response.status, result, config.rules))
  )
    return tokenResponse;
  if (sfmc && response.status === 200) {
    const token = marketingCloudToken.safeParse(result);
    if (
      !token.success ||
      !returnedOrigin(token.data.rest_instance_url, new URL(definition.apiHosts[0]!).origin)
    )
      return { ...tokenResponse, invalidToken: true };
    return tokenResponse;
  }
  if (auth.method === "jwt_bearer" && auth.dataCloudExchange && response.status === 200) {
    const grant = salesforceCoreToken.safeParse(result);
    const core = auth.dataCloudExchange.salesforceOrigin;
    if (!grant.success || !returnedOrigin(grant.data.instance_url, core))
      return { ...tokenResponse, invalidToken: true };
    // The core bearer lives only for this exchange. Never send it to the Data 360 resource origin.
    const exchange: TokenExchange = async (transport) => {
      const exchanged = await transport.request(new URL("/services/a360/token", core), {
        method: "POST",
        headers: [
          ["content-type", "application/x-www-form-urlencoded;charset=UTF-8"],
          ["accept", "application/json"],
        ],
        body: new URLSearchParams({
          grant_type: "urn:salesforce:grant-type:external:cdp",
          subject_token: grant.data.access_token,
          subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
        }).toString(),
        signal,
        privateHosts: false,
      });
      const exchangeBody = await readProtocolBody(exchanged.body, "json");
      const tokenResponse: TokenResponse = { status: exchanged.status, body: exchangeBody };
      if (
        grantRejected(exchanged.status, exchangeBody, config.rules) ||
        !responseAccepted(exchanged.status, exchangeBody, config.rules)
      )
        return tokenResponse;
      const token = salesforceCloudToken.safeParse(exchangeBody);
      if (
        !token.success ||
        !returnedOrigin(token.data.instance_url, new URL(definition.apiHosts[0]!).origin)
      )
        return { ...tokenResponse, invalidToken: true };
      return tokenResponse;
    };
    saveExchange?.(exchange);
    return exchange(outbound);
  }
  if (queryGrant && response.status === 200) {
    const token = z
      .object({
        access_token: z.string().min(1),
        token_type: z.literal("bearer"),
        expires_in: z.int().positive(),
      })
      .safeParse(result);
    return token.success ? tokenResponse : { ...tokenResponse, invalidToken: true };
  }
  return tokenResponse;
}

export async function configuredRequest(
  outbound: Outbound,
  definition: ConnectionDefinition,
  config: ProtocolRequest,
  credential: StoredCredential,
  signal: AbortSignal,
): Promise<unknown> {
  const url = new URL(config.url),
    parameters: Record<string, string> = {};
  const auth = definition.authentication;
  const sources = {
    accessToken:
      credential.accessToken ??
      (credential.input?.kind === "token" ? credential.input.value : undefined),
    refreshToken: credential.refreshToken,
    clientId: "clientAuthentication" in auth ? auth.clientAuthentication.clientId : undefined,
  };
  for (const [name, value] of Object.entries(config.parameters ?? {})) {
    const resolved = "literal" in value ? value.literal : sources[value.source];
    if (resolved === undefined)
      throw new ServiceError(
        409,
        "protocol-input-missing",
        "A protocol request source is unavailable",
      );
    parameters[name] = resolved;
  }
  let body: string | undefined;
  const headers: [string, string][] = [["accept", "application/json"]];
  if (config.encoding === "query")
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
  else if (config.encoding === "form") {
    body = new URLSearchParams(parameters).toString();
    headers.push(["content-type", "application/x-www-form-urlencoded"]);
  } else {
    body = JSON.stringify(parameters);
    headers.push(["content-type", "application/json"]);
  }
  const request = { target: `${url.pathname}${url.search}`, headers };
  if (config.credential === "accessToken") leaseFor(definition, null, credential).apply(request);
  const response = await outbound.request(url, {
    method: config.method,
    rawTarget: request.target,
    headers: request.headers,
    ...(body !== undefined ? { body } : {}),
    signal,
    privateHosts: definition.privateHosts,
  });
  const value = await readProtocolBody(response.body, "json");
  if (!responseAccepted(response.status, value, config.response))
    throw new ServiceError(
      502,
      "protocol-request-failed",
      "The provider refused the configured request",
    );
  return value;
}
