import { z } from "zod";
import { ServiceError } from "../platform/errors.ts";
import type { Outbound } from "../platform/outbound.ts";
import { readProtocolBody } from "./protocol.ts";
import type { Authentication, ConnectionDefinition, CredentialInput } from "./types.ts";

type TableauAuth = Extract<Authentication, { method: "tableau_pat" }>;
type Site = Pick<ConnectionDefinition, "apiHosts" | "privateHosts">;
const sessionToken = z
  .string()
  .min(1)
  .max(16384)
  .regex(/^[\x21-\x7e]+$/);
const reply = z.object({
  credentials: z.object({
    token: sessionToken,
    site: z.object({ id: z.guid(), contentUrl: z.string() }),
    user: z.object({ id: z.guid() }),
  }),
});
function endpoint(site: Site, auth: TableauAuth, action: "signin" | "signout") {
  return new URL(`/api/${auth.apiVersion}/auth/${action}`, site.apiHosts[0]);
}
export async function signOutTableau(
  outbound: Outbound,
  site: Site,
  auth: TableauAuth,
  token: string,
) {
  const response = await outbound.request(endpoint(site, auth, "signout"), {
    method: "POST",
    headers: [
      ["X-Tableau-Auth", token],
      ["accept", "application/json"],
    ],
    signal: AbortSignal.timeout(5000),
    privateHosts: site.privateHosts,
  });
  await readProtocolBody(response.body, "json");
  if (response.status !== 204) throw new Error("Tableau session sign-out was refused");
}
export async function signInTableau(
  outbound: Outbound,
  site: Site,
  auth: TableauAuth,
  input: Extract<CredentialInput, { kind: "tableau-pat" }>,
  signal: AbortSignal,
) {
  let status: number;
  let body: unknown;
  try {
    const response = await outbound.request(endpoint(site, auth, "signin"), {
      method: "POST",
      headers: [
        ["accept", "application/json"],
        ["content-type", "application/json"],
      ],
      body: JSON.stringify({
        credentials: {
          personalAccessTokenName: input.name,
          personalAccessTokenSecret: input.secret,
          site: { contentUrl: auth.siteContentUrl },
        },
      }),
      signal,
      privateHosts: site.privateHosts,
    });
    status = response.status;
    body = await readProtocolBody(response.body, "json");
  } catch (error) {
    if (error instanceof ServiceError && error.upstream === "not-sent") throw error;
    throw new ServiceError(
      502,
      "exchange-uncertain",
      "The Tableau sign-in may have reached the provider",
      { upstream: "not-sent" },
    );
  }
  const rejected = z.object({
    error: z.object({ code: z.union([z.literal("401001"), z.literal(401001)]) }),
  });
  if (status === 401 && rejected.safeParse(body).success) return null;
  if (status !== 200)
    throw new ServiceError(
      502,
      status >= 500 ? "exchange-uncertain" : "exchange-failed",
      "Tableau did not confirm sign-in",
      { upstream: "not-sent" },
    );
  const result = reply.safeParse(body);
  if (
    !result.success ||
    result.data.credentials.site.id.toLowerCase() !== auth.siteId ||
    result.data.credentials.site.contentUrl !== auth.siteContentUrl
  ) {
    const issued = z.object({ credentials: z.object({ token: sessionToken }) }).safeParse(body);
    if (issued.success) {
      try {
        await signOutTableau(outbound, site, auth, issued.data.credentials.token);
      } catch {
        /* Business traffic is blocked even when cleanup of the unverified session fails. */
      }
    }
    throw new ServiceError(
      502,
      "tableau-session-unverified",
      "Tableau returned an unverified site or user",
      { upstream: "not-sent" },
    );
  }
  return {
    token: result.data.credentials.token,
    userId: result.data.credentials.user.id.toLowerCase(),
  };
}
