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
  Placement,
  ProtocolRequest,
  ResponseRules,
  StoredCredential,
  TokenResponseConfig,
} from "./types.ts";
import {
  awsCredentialSchema,
  basicCredentialSchema,
  type CredentialChecks,
  credentialSchema,
  existingCredentialChecks,
  importCredentialSchema,
  jwtCredentialSchema,
  tokenCredentialSchema,
} from "./validation.ts";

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

type NormalizedCredential = Exclude<CredentialInput, { kind: "import" }>;
type CredentialValidation = {
  valid: boolean;
  credential: NormalizedCredential | null | undefined;
  error?: ServiceError;
};

function credentialRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}
function credentialKind(raw: unknown, parsed: ReturnType<typeof credentialSchema.safeParse>) {
  if (parsed.success) return parsed.data.kind;
  const record = credentialRecord(raw);
  if (record)
    for (const variant of credentialSchema.options) {
      const kind = variant.shape.kind.safeParse(record.kind);
      if (kind.success) return kind.data;
    }
  return undefined;
}

type CredentialSource = {
  raw: unknown;
  parsed: ReturnType<typeof credentialSchema.safeParse>;
  kind: CredentialInput["kind"] | undefined;
  importSelectors?: NonNullable<CredentialChecks["credentialImportInputs"]>["fields"];
};
function readCredential(raw: unknown): CredentialSource {
  const parsed = credentialSchema.safeParse(raw, fieldErrorOptions);
  return { raw, parsed, kind: credentialKind(raw, parsed) };
}
function normalizedInput(source: CredentialSource) {
  return source.parsed.success && source.parsed.data.kind !== "import"
    ? source.parsed.data
    : undefined;
}
function captureCredentialFailure(errors: ServiceError[], run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (!(error instanceof ServiceError) || error.code !== "invalid-request" || !error.fields)
      throw error;
    errors.push(error);
  }
}

function resolveCredentialImport(checks: CredentialChecks | undefined, source: CredentialSource) {
  const errors: ServiceError[] = [];
  const unresolved = () => ({ source, errors, complete: false });
  if (!checks) return unresolved();
  const mapping = checks.credentialImportInputs;
  if (!mapping && checks.credentialImport.success && !checks.credentialImport.data) {
    errors.push(invalid([{ path: "credential.kind", rule: "import-not-configured" }]));
    return unresolved();
  }
  if (!mapping) return unresolved();
  const value =
    source.parsed.success && source.parsed.data.kind === "import"
      ? { success: true as const, data: source.parsed.data.value }
      : importCredentialSchema.shape.value.safeParse(credentialRecord(source.raw)?.value);
  if (!value.success) return unresolved();
  let json: unknown;
  try {
    json = JSON.parse(value.data);
  } catch {
    errors.push(invalid([{ path: "credential", rule: "json" }]));
    return unresolved();
  }
  let complete = checks.credentialImport.success;
  if (mapping.tokenEndpoint.success && mapping.tokenEndpoint.data) {
    const endpoint = select(json, mapping.tokenEndpoint.data);
    let url: URL | undefined;
    try {
      url = new URL(typeof endpoint === "string" ? endpoint : "");
    } catch {}
    const authentication = checks.authentication.success ? checks.authentication.data : undefined;
    if (!url || url.protocol !== "https:" || url.username || url.password || url.hash)
      errors.push(invalid([{ path: "credential", rule: "configured-token-endpoint" }]));
    else if (!authentication) complete = false;
    else if (!("tokenEndpoint" in authentication) || url.href !== authentication.tokenEndpoint)
      errors.push(invalid([{ path: "credential", rule: "configured-token-endpoint" }]));
  }
  const selected: Record<string, unknown> = { kind: "jwt" };
  for (const [field, selector] of Object.entries(mapping.fields)) {
    if (selector.success && selector.data) selected[field] = select(json, selector.data);
  }
  const mapped = readCredential(selected);
  mapped.importSelectors = mapping.fields;
  if (
    !mapped.parsed.success &&
    mapped.parsed.error.issues.some((issue) => {
      const selector = mapping.fields[issue.path[0] as keyof typeof mapping.fields];
      return selector?.success && selector.data;
    })
  )
    errors.push(invalid([{ path: "credential", rule: "import-fields" }]));
  return { source: mapped, errors, complete: complete && mapped.parsed.success };
}

function jwtCredentialErrors(
  claims: JwtClaims | ExchangeJwtClaims,
  source: CredentialSource,
  protocolWrite: boolean,
) {
  const errors: ServiceError[] = [];
  const input = normalizedInput(source);
  const record = credentialRecord(source.raw);
  const key =
    input?.kind === "jwt"
      ? { success: true as const, data: input.privateKey }
      : jwtCredentialSchema.shape.privateKey.safeParse(record?.privateKey);
  if (key.success) captureCredentialFailure(errors, () => signingKey(key.data, claims.algorithm));
  const keyId =
    input?.kind === "jwt"
      ? { success: true as const, data: input.keyId }
      : jwtCredentialSchema.shape.keyId.safeParse(record?.keyId);
  const valueAvailable = (field: "keyId" | "subject") => {
    const selector = source.importSelectors?.[field];
    return !selector || (selector.success && (!!selector.data || !protocolWrite));
  };
  if (valueAvailable("keyId") && keyId.success && requiresCredentialKeyId(claims) && !keyId.data)
    errors.push(invalid([{ path: "credential.keyId", rule: "required" }]));
  const subject =
    input?.kind === "jwt"
      ? { success: true as const, data: input.subject }
      : jwtCredentialSchema.shape.subject.safeParse(record?.subject);
  if (
    valueAvailable("subject") &&
    subject.success &&
    typeof claims.subject === "object" &&
    claims.subject.credential === "subject" &&
    !subject.data
  )
    errors.push(invalid([{ path: "credential.subject", rule: "required" }]));
  return errors;
}

function headerPairCredentialErrors(source: CredentialSource) {
  const errors: ServiceError[] = [];
  const input = normalizedInput(source);
  const record = credentialRecord(source.raw);
  for (const key of ["username", "password"] as const) {
    const value =
      input?.kind === "basic"
        ? { success: true as const, data: input[key] }
        : basicCredentialSchema.shape[key].safeParse(record?.[key]);
    if (!value.success) continue;
    try {
      validateHeaderValue(key, value.data);
    } catch {
      errors.push(invalid([{ path: `credential.${key}`, rule: "header-safe" }]));
    }
  }
  return errors;
}

function tokenCredentialErrors(
  placement: Placement,
  source: CredentialSource,
  hosts: string[] | undefined,
) {
  const errors: ServiceError[] = [];
  const input = normalizedInput(source);
  const value =
    input?.kind === "token"
      ? { success: true as const, data: input.value }
      : tokenCredentialSchema.shape.value.safeParse(credentialRecord(source.raw)?.value);
  if (!value.success) return { errors, complete: false };
  if (placement.kind === "plaid-item" && !/^[\x21-\x7e]{1,4096}$/.test(value.data))
    errors.push(invalid([{ path: "credential.value", rule: "plaid-item-access-token" }]));
  else if (placement.kind === "basic-api-key" && /[:\x00-\x1f\x7f]/u.test(value.data))
    errors.push(invalid([{ path: "credential.value", rule: "valid-basic-api-key" }]));
  else if (placement.kind === "webhook-url") {
    if (!hosts) return { errors, complete: false };
    captureCredentialFailure(errors, () => webhookPath(hosts[0], value.data));
  } else if (placement.kind !== "query" && /[\r\n\0]/.test(value.data))
    errors.push(invalid([{ path: "credential.value", rule: "header-safe" }]));
  return { errors, complete: true };
}

function awsCredentialErrors(source: CredentialSource, now: Date) {
  const input = normalizedInput(source);
  const expiry =
    input?.kind === "aws"
      ? { success: true as const, data: input.expiresAt }
      : awsCredentialSchema.shape.expiresAt.safeParse(credentialRecord(source.raw)?.expiresAt);
  return expiry.success && expiry.data && Date.parse(expiry.data) <= now.getTime()
    ? [invalid([{ path: "credential.expiresAt", rule: "future-aws-expiry" }])]
    : [];
}

function staticCredentialErrors(checks: CredentialChecks, source: CredentialSource) {
  const errors: ServiceError[] = [];
  if (!checks.credentialPlacement.success) return { errors, complete: false };
  const placement = checks.credentialPlacement.data;
  const expected = usesAwsCredentials(placement)
    ? "aws"
    : requiresCredentialPair(placement)
      ? "basic"
      : "token";
  if (source.kind !== expected) errors.push(invalid([{ path: "credential.kind", rule: expected }]));
  if (source.kind === "basic" && placement.kind === "header-pair")
    errors.push(...headerPairCredentialErrors(source));
  if (source.kind === "token" && expected === "token") {
    const checked = tokenCredentialErrors(
      placement,
      source,
      checks.apiHosts.success ? checks.apiHosts.data : undefined,
    );
    return { errors: [...errors, ...checked.errors], complete: checked.complete };
  }
  return { errors, complete: true };
}

function checkCredential(
  checks: CredentialChecks | undefined,
  raw: unknown,
  now: Date,
  operatorWrite: boolean,
): CredentialValidation {
  const failures: ServiceError[] = [];
  // A recovered field may add a diagnostic, but only complete parsed input can be returned.
  const finish = (
    credential: NormalizedCredential | null | undefined,
    complete: boolean,
  ): CredentialValidation => {
    const error =
      failures.length === 1
        ? failures[0]
        : failures.length
          ? invalid(failures.flatMap((failure) => failure.fields ?? []))
          : undefined;
    return {
      valid: complete && !error,
      credential: complete && !error ? credential : undefined,
      ...(error ? { error } : {}),
    };
  };
  const authentication = checks?.authentication.success ? checks.authentication.data : undefined;
  const ruleInputs = checks?.authenticationInputs;
  const ownership = checks?.ownership.success ? checks.ownership.data : undefined;
  if (operatorWrite && raw === undefined) return finish(undefined, true);
  if (operatorWrite && raw === null) {
    if (ownership === "personal" || authentication?.method === "none")
      failures.push(invalid([{ path: "credential", rule: "shared-credential-only" }]));
    return finish(
      null,
      ownership === "shared" && !!authentication && authentication.method !== "none",
    );
  }
  let source = readCredential(raw);
  let complete = source.parsed.success;
  if (!source.parsed.success)
    failures.push(invalid(fieldErrors(source.parsed.error, "credential")));
  if (operatorWrite && ownership === "personal" && authentication?.method !== "none")
    failures.push(invalid([{ path: "credential", rule: "shared-credential-only" }]));
  if (source.kind === "import") {
    const imported = resolveCredentialImport(checks, source);
    source = imported.source;
    failures.push(...imported.errors);
    complete = complete && imported.complete;
  }
  if (source.kind === "aws") failures.push(...awsCredentialErrors(source, now));
  if (!authentication || !checks) complete = false;
  if (checks && ruleInputs && source.kind && source.kind !== "import") {
    if (ruleInputs.method === "tableau_pat") {
      if (source.kind !== "tableau-pat")
        failures.push(invalid([{ path: "credential.kind", rule: "tableau-pat" }]));
    } else if (ruleInputs.method === "static") {
      const checked = staticCredentialErrors(checks, source);
      failures.push(...checked.errors);
      complete = complete && checked.complete;
    } else if (
      ruleInputs.method === "jwt_bearer" ||
      ruleInputs.method === "signed_jwt_exchange" ||
      ruleInputs.method === "signed_jwt_direct"
    ) {
      if (source.kind !== "jwt") failures.push(invalid([{ path: "credential.kind", rule: "jwt" }]));
      else if (ruleInputs.claims)
        failures.push(...jwtCredentialErrors(ruleInputs.claims, source, checks.protocolWrite));
      else complete = false;
    } else failures.push(invalid([{ path: "credential", rule: "method-has-no-input-credential" }]));
  }
  const input = normalizedInput(source);
  return finish(input as NormalizedCredential | undefined, complete && !!input);
}

export function normalizeCredential(
  definition: Definition,
  raw: unknown,
  now = new Date(),
): NormalizedCredential {
  const result = checkCredential(existingCredentialChecks(definition), raw, now, false);
  if (result.error) throw result.error;
  if (!result.valid || !result.credential)
    throw new TypeError("Credential validation requires a complete definition");
  return result.credential;
}

/** Operator writes use the same field and protocol owner as personal intake. */
export function validateCredential(
  checks: CredentialChecks | undefined,
  raw: unknown,
  now = new Date(),
): CredentialValidation {
  return checkCredential(checks, raw, now, true);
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
