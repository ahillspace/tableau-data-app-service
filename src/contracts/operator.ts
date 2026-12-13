export type Ownership = "shared" | "personal";
export const AWS_JSON_SERVICES = [
  "athena",
  "ce",
  "dynamodb",
  "glue",
  "logs",
  "redshift-data",
] as const;
export type AwsJsonService = (typeof AWS_JSON_SERVICES)[number];
export type Placement =
  | { kind: "bearer" }
  | { kind: "bearer-client-id"; name: string }
  | { kind: "plaid-item"; clientId: string }
  | { kind: "meta-app-secret-proof" }
  | { kind: "webhook-url" }
  | { kind: "aws-bedrock-model"; region: string; modelId: string }
  | { kind: "aws-s3-read"; region: string; bucket: string }
  | { kind: "aws-sigv4"; service: AwsJsonService; region: string }
  | { kind: "header"; name: string; prefix?: string }
  | { kind: "query"; name: string }
  | { kind: "basic" }
  | { kind: "basic-api-key" }
  | { kind: "header-pair"; usernameHeader: string; passwordHeader: string };

export function usesAwsCredentials(
  placement: Placement,
): placement is Extract<Placement, { kind: "aws-sigv4" | "aws-s3-read" | "aws-bedrock-model" }> {
  return (
    placement.kind === "aws-sigv4" ||
    placement.kind === "aws-s3-read" ||
    placement.kind === "aws-bedrock-model"
  );
}
/** Both placements use one sealed, atomically rotated username/password credential. */
export function requiresCredentialPair(placement: Placement): boolean {
  return placement.kind === "basic" || placement.kind === "header-pair";
}
export type Selector = string[];
export type Predicate =
  | { path: Selector; oneOf: string[] }
  | { path: Selector; equals: string | number | boolean | null }
  | { path: Selector; exists: boolean };
export type ResponseRules = {
  successStatuses: number[];
  success?: Predicate[];
  failure?: Predicate[];
  rejectedGrant?: Predicate[];
};
export type TokenMapping = {
  accessToken: Selector;
  refreshToken?: Selector;
  expiresIn?: Selector;
  expiresAt?: Selector;
  scope?: Selector;
  scopeSeparator?: string;
  accountId?: Selector[];
  accountName?: Selector[];
};
export type TokenResponseConfig = {
  format: "json" | "form";
  rules: ResponseRules;
  mapping: TokenMapping;
};
export type ScopeParameter = { name: string; separator: " " | "," };
export type JwtClaims = {
  algorithm: "RS256" | "ES256";
  issuer: string | { credential: "issuer" };
  subject?: string | { credential: "subject" | "issuer" };
  audience: string | { source: "selectedOrigin" };
  scope?: { source: "scopes"; separator: " " | "," };
  keyId?: string | { credential: "keyId"; required?: boolean | undefined } | undefined;
  ttlSeconds: number;
};
export function requiresCredentialKeyId(jwt: Pick<JwtClaims, "keyId">): boolean {
  return typeof jwt.keyId === "object" && jwt.keyId.required === true;
}
/** A machine assertion sent as the bearer of a token exchange. The destination may omit aud. */
export type ExchangeJwtClaims = Omit<JwtClaims, "audience"> & {
  audience?: string;
  backdateSeconds?: number;
};
export type ClientAuthentication =
  | { method: "none"; clientId?: string }
  | { method: "client_secret_basic" | "client_secret_post"; clientId: string }
  | { method: "private_key_jwt"; clientId: string; jwt: JwtClaims };
export type Authentication =
  | {
      method: "authorization_code";
      authorizationEndpoint: string;
      ebayRuName?: string;
      tokenEndpoint: string;
      refreshEndpoint?: string;
      refreshRedirectUri?: boolean;
      tokenRequestFormat?: "form" | "json";
      clientAuthentication: ClientAuthentication;
      pkce: "S256" | "none";
      scopeParameter: ScopeParameter;
      authorizeParameters?: Record<string, string>;
      tokenParameters?: Record<string, string>;
      refreshParameters?: Record<string, string>;
      response: TokenResponseConfig;
      refreshResponse?: TokenResponseConfig;
    }
  | {
      method: "client_credentials";
      tokenRequestFormat?: "form" | "marketo-identity" | "domo-identity" | "sfmc-identity";
      tokenEndpoint: string;
      clientAuthentication: ClientAuthentication;
      scopeParameter: ScopeParameter;
      tokenParameters?: Record<string, string>;
      response: TokenResponseConfig;
    }
  | {
      method: "jwt_bearer";
      dataCloudExchange?: { salesforceOrigin: string };
      tokenEndpoint: string;
      clientAuthentication: ClientAuthentication;
      jwt: JwtClaims;
      tokenParameters?: Record<string, string>;
      response: TokenResponseConfig;
    }
  | {
      method: "signed_jwt_exchange";
      tokenEndpoint: string;
      jwt: ExchangeJwtClaims;
      response: TokenResponseConfig;
    }
  | { method: "signed_jwt_direct"; jwt: JwtClaims }
  | {
      method: "tableau_pat";
      apiVersion: string;
      siteContentUrl: string;
      siteId: string;
      sessionCacheSeconds: number;
    }
  | { method: "static" }
  | { method: "none" };
export type RequestValue =
  | { literal: string }
  | { source: "accessToken" | "refreshToken" | "clientId" };
export type ProtocolRequest = {
  url: string;
  method: "GET" | "POST" | "DELETE";
  credential: "none" | "accessToken";
  parameters?: Record<string, RequestValue>;
  encoding: "query" | "form" | "json";
  response: ResponseRules;
};
export type AccountLookup = ProtocolRequest & { id: Selector[]; name?: Selector[] };
export type CredentialImport = {
  format: "json";
  fields: { privateKey: Selector; issuer: Selector; subject?: Selector; keyId?: Selector };
  tokenEndpoint?: Selector;
};
/** Finite synchronous Slack responses; no executable validators or remote option sources. */
export type BlockKitResponses = {
  appId: string;
  teamIds: string[];
  menus: { actionId: string; options: { label: string; value: string }[] }[];
  views: {
    callbackId: string;
    fields: (
      | {
          blockId: string;
          actionId: string;
          kind: "text";
          minLength: number;
          maxLength: number;
          error: string;
        }
      | { blockId: string; actionId: string; kind: "choice"; values: string[]; error: string }
    )[];
  }[];
};

export type SignedForm = {
  blockKit?: BlockKitResponses;
  jsonParameter?: string;
  when?: Predicate;
  fields: Record<string, Selector>;
};
export type EventValue = { json: Selector } | { header: string } | { literal: string };
export type Webhook = {
  verification:
    | {
        kind: "hmac";
        algorithm: "sha256";
        header: string;
        prefix: string;
        encoding: "hex" | "base64";
        form?: SignedForm;
        timestamp?: { header: string; toleranceSeconds: number };
        bodyTimestamp?: {
          path: Selector;
          unit: "seconds" | "milliseconds";
          toleranceSeconds: number;
        };
        parts: ({ literal: string } | { timestamp: true } | { rawBody: true })[];
      }
    | {
        kind: "compound-hmac";
        header: string;
        timestampKey: string;
        signatureKey: string;
        separator: string;
        algorithm: "sha256";
        encoding: "hex";
        toleranceSeconds: number;
      }
    | { kind: "body-secret"; batch: Selector; secret: Selector }
    | { kind: "http-basic"; username: string };
  handshake?:
    | {
        kind: "verified-json-echo";
        when: Predicate;
        value: Selector;
        response: "json" | "text";
        responseKey?: string;
      }
    | { kind: "query-echo"; parameter: string; response: "text" };
  event: {
    batch?: Selector;
    id?: EventValue;
    type: EventValue;
    account: EventValue[];
    payload?: Selector | { fields: Record<string, Selector> };
    omit?: Selector[];
  };
};
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
export type OperationBinding = {
  enabled: boolean;
  contractMajor: number;
  options: Record<string, JsonValue>;
};
export type OperationBindings = Record<string, OperationBinding>;
export type Definition = {
  id: string;
  displayName: string;
  ownership: Ownership;
  apiHosts: string[];
  credentialPlacement: Placement;
  authentication: Authentication;
  audience: string[];
  scopes: string[];
  reauthorizationInterval?: number;
  privateHosts: boolean;
  enabled: boolean;
  accountLookup?: AccountLookup;
  revocation?: ProtocolRequest;
  webhook?: Webhook;
  credentialImport?: CredentialImport;
  operations?: OperationBindings;
};
export type SecretField = "clientSecret" | "signingSecret" | "signingPrivateKey";
export type SecretMeta = { set: boolean; setAt: string | null };
export type DefinitionView = Definition & {
  retired: boolean;
  generation: number;
  version: number;
  secrets: Record<SecretField, SecretMeta>;
  credential: SecretMeta;
  setup: SetupView;
  connectionCounts: { connected: number; needsAuthorization: number; disconnected: number };
};
export type CredentialInput =
  | { kind: "tableau-pat"; name: string; secret: string }
  | { kind: "token"; value: string }
  | { kind: "basic"; username: string; password: string }
  | {
      kind: "aws";
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
      expiresAt?: string;
    }
  | { kind: "jwt"; privateKey: string; issuer: string; subject?: string; keyId?: string }
  | { kind: "import"; value: string };
export type DefinitionWrite = Definition & {
  secrets?: Partial<Record<SecretField, string | null>>;
  credential?: CredentialInput | null;
};
export type CatalogTemplate = {
  id: string;
  name: string;
  description: string;
  definition: Partial<Definition>;
};
export type SetupView = {
  state: "ready" | "needs-setup" | "disabled" | "retired";
  missing: string[];
  actions: ("connect" | "set-credential" | "set-secrets")[];
};
export type ConnectResult =
  | { kind: "connected"; definitionId: string; connectionId: string }
  | { kind: "redirect"; transactionId: string; url: string; expiresAt: string };
export type OperatorSessionView = {
  operator: { displayName: string };
  expiresAt: string;
  csrfToken: string;
};
export type Observation<T> = {
  state: "ok" | "disabled" | "unavailable" | "stale" | "unknown";
  observedAt: string | null;
  value: T | null;
};
export type StatusView = {
  observedAt: string;
  version: string;
  revision: number;
  readiness: Observation<{ ready: boolean }>;
  database: Observation<{ reachable: boolean }>;
  events: Observation<{ connected: boolean }>;
  processes: {
    instanceId: string;
    role: "api" | "worker";
    startedAt: string;
    lastHeartbeatAt: string;
    state: "ok" | "stale";
    uptimeSeconds: number;
  }[];
  connections: Observation<Record<"connected" | "needs-authorization" | "disconnected", number>>;
  jobs: Observation<Record<string, number>>;
  activity: Observation<{ windowSeconds: 900; activeSessions: number; activeApps: number }>;
};
export type Histogram = { upperBoundsMs: (number | null)[]; counts: number[] };
export type MetricTotals = {
  requests: number;
  errors: number;
  upstreamSamples: number;
  upstreamHistogram: Histogram;
  upstreamP50Ms: number | null;
  upstreamP95Ms: number | null;
  refreshFailures: number;
  exchangeFailures: number;
};
export type MetricSeries = MetricTotals & {
  minute: string;
  definitionId: string;
  status: number | "transport-error" | "cancelled" | "service-error";
};
export type MetricsView = {
  from: string;
  to: string;
  observedAt: string;
  flushedThrough: string | null;
  mayBeIncomplete: boolean;
  series: MetricSeries[];
  totals: MetricTotals;
};
export type AuditEntry = {
  id: string;
  at: string;
  action: string;
  actor: string;
  subject: string | null;
  detail: Record<string, unknown>;
};

/** Identity confirmed by a provider before a later operation step failed. */
export type ConfirmedResource = { kind: string; id: string };
