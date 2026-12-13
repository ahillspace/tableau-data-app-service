import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import type { DeploymentConfig } from "../platform/bootstrap.ts";
import { ServiceError } from "../platform/errors.ts";
import type { Log } from "../platform/log.ts";
import type { Identity, Principal } from "./types.ts";

type Site = Pick<Identity, "deploymentId" | "siteId">;
type GroupSite = Site & { groups: readonly string[] };
type Viewer = Pick<Principal, "identity" | "siteContentUrl" | "userName">;
export type GroupCheck = (viewer: Viewer, groups: readonly string[]) => Promise<boolean>;

const identifier = z.string().regex(/^[\x21-\x7e]+$/);
const site = { deploymentId: identifier, siteId: z.guid() };
const connection = z.strictObject({
  ...site,
  datasourceId: z.guid(),
  clientId: identifier,
  secretId: identifier,
  secret: identifier,
});
const configuration = z.strictObject({ sites: z.array(connection).min(1) });
export type MembershipConfig = z.infer<typeof connection> & { podOrigin: string };

function invalid(path: string, rule: string) {
  return new ServiceError(500, "invalid-admission-policy", "Invalid Tableau group configuration", {
    fields: [{ path, rule }],
  });
}

function sameSite(a: Site, b: Site) {
  return a.deploymentId === b.deploymentId && a.siteId === b.siteId;
}

/** The policy already has one rule per site. Require a one-to-one match with its group sites. */
function groupBindings<T extends Site>(
  sites: readonly GroupSite[],
  entries: readonly T[],
  path: string,
) {
  const expected = sites.filter((s) => s.groups.length);
  if (entries.length !== expected.length) throw invalid(path, "one-entry-per-group-site");
  return expected.map((rule) => {
    const entry = entries.find((item) => sameSite(item, rule));
    if (!entry) throw invalid(path, "one-entry-per-group-site");
    return { rule, entry };
  });
}

export function loadMembership(
  env: Record<string, string | undefined>,
  deployments: readonly DeploymentConfig[],
  sites: readonly GroupSite[],
  log: Log,
): MembershipConfig[] {
  const raw = env.TDAS_ADMISSION_VDS;
  if (raw === undefined && !sites.some((entry) => entry.groups.length)) return [];
  if (raw === undefined) throw invalid("TDAS_ADMISSION_VDS", "required-for-groups");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid("TDAS_ADMISSION_VDS", "json");
  }
  const parsed = configuration.safeParse(value);
  if (!parsed.success) {
    throw new ServiceError(500, "invalid-admission-policy", "Invalid Tableau group configuration", {
      fields: parsed.error.issues.map((issue) => ({
        path: ["TDAS_ADMISSION_VDS", ...issue.path].join("."),
        rule: issue.code,
      })),
    });
  }
  return groupBindings(sites, parsed.data.sites, "TDAS_ADMISSION_VDS.sites").map(({ entry }) => {
    const deployment = deployments.find((d) => d.id === entry.deploymentId);
    if (deployment?.kind !== "tableau-cloud")
      throw invalid("TDAS_ADMISSION_VDS.sites.deploymentId", "tableau-cloud");
    log.protect(entry.secret);
    return { ...entry, podOrigin: new URL(deployment.podOrigin).origin };
  });
}

export function membershipRevision(config: readonly MembershipConfig[]) {
  return config
    .map(({ secret, ...binding }) => binding)
    .sort((a, b) => {
      const first = a.deploymentId + ":" + a.siteId;
      const second = b.deploymentId + ":" + b.siteId;
      return first < second ? -1 : first > second ? 1 : 0;
    });
}

function viewerJwt(config: MembershipConfig, userName: string) {
  const header = { alg: "HS256", kid: config.secretId, iss: config.clientId };
  const claims = {
    iss: config.clientId,
    aud: "tableau",
    sub: userName,
    jti: randomUUID(),
    exp: Math.floor(Date.now() / 1000) + 120,
    scp: ["tableau:viz_data_service:read"],
  };
  const input = [header, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  return input + "." + createHmac("sha256", config.secret).update(input).digest("base64url");
}

// Tableau decodes URL escapes in ISMEMBEROF. Encode raw names once, including literal
// percent signs, so USERS+ and USERS%2B refer to distinct groups.
function groupLiteral(group: string) {
  const encoded = encodeURIComponent(group).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `"${encoded}"`;
}

function membershipQuery(groups: readonly string[]) {
  return {
    fields: [
      { fieldCaption: "TDAS User", calculation: "USERNAME()" },
      ...groups.map((group, index) => ({
        fieldCaption: `TDAS Group ${index}`,
        calculation: `ISMEMBEROF(${groupLiteral(group)})`,
      })),
    ],
  };
}

const tokenReply = z.object({ credentials: z.object({ token: identifier.max(16384) }) });
const viewerReply = z.object({
  credentials: z.object({
    site: z.object({ id: z.guid(), contentUrl: z.string() }),
    user: z.object({ id: z.guid() }),
  }),
});
// Tableau documents both the name list and the list of function descriptions with overloads.
const functionsReply = z.array(z.union([z.string(), z.object({ name: z.string() })]));
// A streamed HTTP 200 can still carry a terminal error alongside partial data.
const queryReply = z.strictObject({ data: z.tuple([z.tuple([z.string()], z.boolean())]) });
const sessionPath = "/api/3.30/auth/";
const vdsPath = "/api/v1/vizql-data-service/";

export function tableauMembership(
  config: readonly MembershipConfig[],
  fetch: typeof globalThis.fetch,
  log: Log,
): GroupCheck {
  return async ({ identity, userName, siteContentUrl }, groups) => {
    const target = config.find((entry) => sameSite(entry, identity));
    let stage = "configuration";
    let status: number | undefined;
    function reportFailure(stage: string, status: number | undefined) {
      // Transport and validation errors can contain delegated credentials or user data.
      log.warn("Tableau group check unavailable", {
        stage,
        status,
        deploymentId: identity.deploymentId,
        siteId: identity.siteId,
      });
    }
    try {
      if (!target || !groups.length) throw new Error();
      const { podOrigin } = target;
      // A second replica can be waiting on the database refresh lock for up to ten seconds.
      const signal = AbortSignal.timeout(8_000);
      async function post(path: string, body: unknown, token?: string) {
        const response = await fetch(new URL(path, podOrigin), {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            ...(token ? { "X-Tableau-Auth": token } : {}),
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal,
        });
        if (response.status !== 200) {
          status = response.status;
          throw new Error();
        }
        return response.json();
      }
      stage = "sign-in";
      const session = await post(sessionPath + "signin", {
        credentials: { jwt: viewerJwt(target, userName), site: { contentUrl: siteContentUrl } },
      });
      const { token } = tokenReply.parse(session).credentials;
      let checkComplete = false;
      try {
        stage = "identity";
        const { site, user } = viewerReply.parse(session).credentials;
        if (
          site.id !== identity.siteId ||
          site.contentUrl !== siteContentUrl ||
          user.id !== identity.userId
        )
          throw new Error();
        stage = "functions";
        const datasource = { datasourceLuid: target.datasourceId };
        const options = { withNewSession: true, bypassMetadataCache: true };
        const capabilities = await post(
          vdsPath + "list-supported-functions",
          { datasource, options },
          token,
        );
        const names = functionsReply
          .parse(capabilities)
          .map((f) => (typeof f === "string" ? f : f.name).toUpperCase());
        if (!names.includes("ISMEMBEROF") || !names.includes("USERNAME")) throw new Error();
        stage = "query";
        const result = await post(
          vdsPath + "query-datasource",
          {
            datasource,
            query: membershipQuery(groups),
            // A second row must be visible so a malformed source cannot look like a single row.
            options: { ...options, returnFormat: "ARRAYS", disaggregate: true, rowLimit: 2 },
          },
          token,
        );
        const [name, ...memberships] = queryReply.parse(result).data[0];
        if (name !== userName || memberships.length !== groups.length) throw new Error();
        checkComplete = true;
        return memberships.some(Boolean);
      } finally {
        const response = await fetch(new URL(sessionPath + "signout", podOrigin), {
          method: "POST",
          headers: { "X-Tableau-Auth": token },
          redirect: "error",
          signal: AbortSignal.timeout(1_500),
        }).catch(() => undefined);
        if (response?.status !== 204) {
          if (!checkComplete) reportFailure("sign-out", response?.status);
          else {
            stage = "sign-out";
            status = response?.status;
            throw new Error();
          }
        }
      }
    } catch {
      reportFailure(stage, status);
      throw new ServiceError(503, "admission-unavailable", "Service access could not be verified");
    }
  };
}

const account = z.strictObject({ userId: z.guid(), username: z.string().min(1).max(500) });
const qualification = z.strictObject({
  sites: z
    .array(
      z.strictObject({
        ...site,
        siteContentUrl: z.string().regex(/^[A-Za-z0-9_-]{0,255}$/),
        member: account,
        nonmember: account,
      }),
    )
    .min(1),
});

/** Check the target directly, without consulting or seeding the admission cache. */
export async function verifyMembership(
  sites: readonly GroupSite[],
  check: GroupCheck,
  fixtures: unknown,
): Promise<void> {
  if (fixtures === undefined && !sites.some((rule) => rule.groups.length)) return;
  const parsed = qualification.safeParse(fixtures);
  if (!parsed.success) throw invalid("--verify-groups", "member-and-nonmember-required");
  const pairs = groupBindings(sites, parsed.data.sites, "--verify-groups");
  for (const { entry } of pairs) {
    if (
      entry.member.userId.toLowerCase() === entry.nonmember.userId.toLowerCase() ||
      entry.member.username === entry.nonmember.username
    )
      throw invalid("--verify-groups", "distinct-accounts");
  }
  for (const { entry, rule } of pairs) {
    const { deploymentId, siteId, siteContentUrl } = entry;
    for (const role of ["member", "nonmember"] as const) {
      const person = entry[role];
      const member = await check(
        {
          identity: { deploymentId, siteId, userId: person.userId },
          siteContentUrl,
          userName: person.username,
        },
        rule.groups,
      );
      if (member !== (role === "member")) throw invalid("--verify-groups", "unexpected-membership");
    }
  }
}
