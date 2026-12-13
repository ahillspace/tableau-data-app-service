import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { FieldError } from "../platform/errors.ts";
import type { Definition } from "./types.ts";

const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const myDomain = new RegExp("^https://" + label + "(?:\\.sandbox)?\\.my\\.salesforce\\.com$");
const dataCloud = new RegExp("^https://(?:" + label + "\\.)+c360a\\.salesforce\\.com$");
const marketingIdentity = new RegExp(
  "^https://(" + label + ")\\.auth\\.marketingcloudapis\\.com/v2/token$",
);
const mapping = { accessToken: ["access_token"], expiresIn: ["expires_in"] };

// Returned tenant URLs are compared with the saved authority before any token can reach a business request.
export function returnedOrigin(value: unknown, expected: string) {
  return value === expected || value === expected + "/";
}
const bearer = z.object({
  access_token: z
    .string()
    .min(1)
    .max(65536)
    .regex(/^[^\s\x00-\x1f\x7f]+$/),
  token_type: z.string().regex(/^bearer$/i),
});
export const salesforceCoreToken = bearer.extend({ instance_url: z.string() });
export const salesforceCloudToken = bearer.extend({
  instance_url: z.string(),
  expires_in: z.int().positive(),
});
export const marketingCloudToken = bearer.extend({
  rest_instance_url: z.string(),
  expires_in: z.int().positive(),
});

export function validateSalesforceIdentity(
  d: Partial<
    Pick<
      Definition,
      | "authentication"
      | "ownership"
      | "privateHosts"
      | "credentialPlacement"
      | "accountLookup"
      | "revocation"
      | "apiHosts"
      | "scopes"
    >
  >,
  errors: FieldError[],
) {
  const a = d.authentication;
  if (!a) return;
  const sfmc = a.method === "client_credentials" && a.tokenRequestFormat === "sfmc-identity";
  const exchange = a.method === "jwt_bearer" ? a.dataCloudExchange : undefined;
  if (!sfmc && !exchange) return;
  if (!("response" in a)) return;
  if (
    (d.ownership !== undefined && d.ownership !== "shared") ||
    d.privateHosts ||
    (d.credentialPlacement && d.credentialPlacement.kind !== "bearer") ||
    d.accountLookup ||
    d.revocation ||
    a.response.format !== "json" ||
    !isDeepStrictEqual(a.response.mapping, mapping) ||
    !isDeepStrictEqual(a.response.rules.successStatuses, [200])
  )
    errors.push({ path: "authentication", rule: "fixed-salesforce-shared-expiring-bearer" });
  const origins = d.apiHosts?.map((h) => new URL(h).origin);
  if (a.method === "client_credentials") {
    const tenant = marketingIdentity.exec(a.tokenEndpoint)?.[1];
    if (
      !tenant ||
      (origins && !origins.every((o) => o === `https://${tenant}.rest.marketingcloudapis.com`))
    )
      errors.push({ path: "apiHosts", rule: "matching-marketing-cloud-tenant-origins" });
    if (
      a.clientAuthentication.method !== "client_secret_post" ||
      a.scopeParameter.name !== "scope" ||
      a.scopeParameter.separator !== " " ||
      (d.scopes && !isDeepStrictEqual(d.scopes, ["data_extensions_read"])) ||
      !a.tokenParameters ||
      Object.keys(a.tokenParameters).length !== 1 ||
      !/^[1-9]\d{0,14}$/.test(a.tokenParameters.account_id ?? "")
    )
      errors.push({
        path: "authentication",
        rule: "marketing-cloud-data-extension-read-and-bound-mid",
      });
  } else if (a.method === "jwt_bearer" && exchange) {
    const core = exchange.salesforceOrigin;
    if (
      !myDomain.test(core) ||
      a.tokenEndpoint !== core + "/services/oauth2/token" ||
      (origins && !origins.every((o) => o === origins[0] && dataCloud.test(o)))
    )
      errors.push({ path: "apiHosts", rule: "fixed-salesforce-mydomain-and-data-cloud-tenant" });
    if (
      a.clientAuthentication.method !== "none" ||
      a.clientAuthentication.clientId ||
      a.jwt.algorithm !== "RS256" ||
      !a.jwt.subject ||
      typeof a.jwt.audience !== "string" ||
      ![core, "https://login.salesforce.com", "https://test.salesforce.com"].includes(
        a.jwt.audience,
      ) ||
      a.jwt.scope ||
      d.scopes?.length ||
      Object.keys(a.tokenParameters ?? {}).length
    )
      errors.push({ path: "authentication", rule: "salesforce-data-cloud-jwt-grant" });
  }
}
