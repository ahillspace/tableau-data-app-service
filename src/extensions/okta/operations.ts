import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  orgOrigin: z
    .string()
    .regex(/^https:\/\/[a-zA-Z0-9-]+\.(?:okta\.com|okta-emea\.com|oktapreview\.com)$/),
});
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const page = {
  after: z.string().min(1).max(16384).optional(),
  limit: z.number().int().min(1).max(200).default(100),
};
const status = z.enum([
  "ACTIVE",
  "DEPROVISIONED",
  "LOCKED_OUT",
  "PASSWORD_EXPIRED",
  "PROVISIONED",
  "RECOVERY",
  "STAGED",
  "SUSPENDED",
]);
const user = z.object({
  id: z.string(),
  status: z.string(),
  created: z.string().optional(),
  activated: z.string().nullable().optional(),
  lastUpdated: z.string().optional(),
  lastLogin: z.string().nullable().optional(),
  profile: z
    .object({
      firstName: z.string().nullable().optional(),
      lastName: z.string().nullable().optional(),
      displayName: z.string().nullable().optional(),
      department: z.string().nullable().optional(),
      title: z.string().nullable().optional(),
      organization: z.string().nullable().optional(),
    })
    .optional(),
});
const group = z.object({
  id: z.string(),
  type: z.string().optional(),
  created: z.string().optional(),
  lastUpdated: z.string().optional(),
  lastMembershipUpdated: z.string().optional(),
  profile: z.object({ name: z.string() }).optional(),
  _embedded: z
    .object({
      stats: z
        .object({ usersCount: z.number().int().optional(), appsCount: z.number().int().optional() })
        .optional(),
    })
    .optional(),
});
const event = z.object({
  uuid: z.string(),
  published: z.string(),
  eventType: z.string(),
  severity: z.string().optional(),
  actor: z.object({ id: z.string().optional(), type: z.string().optional() }).optional(),
  target: z
    .array(z.object({ id: z.string().optional(), type: z.string().optional() }))
    .nullable()
    .optional(),
  outcome: z.object({ result: z.string().optional() }).optional(),
});
const window = {
  since: z.iso.datetime({ offset: true }),
  until: z.iso.datetime({ offset: true }),
  after: page.after,
  limit: z.number().int().min(1).max(1000).default(100),
};
function invalid() {
  return new ServiceError(502, "okta-invalid-response", "Okta returned an unexpected response", {
    upstream: "may-have-been-sent",
  });
}
function nextAfter(
  headers: [string, string][],
  origin: string,
  path: string,
  query: URLSearchParams,
) {
  const links = headers
    .filter(([k]) => k.toLowerCase() === "link")
    .map(([, v]) => v)
    .join(",");
  const matches = [...links.matchAll(/<([^>]+)>\s*;\s*rel="next"/g)];
  if (!matches.length) return undefined;
  if (matches.length !== 1) throw invalid();
  let url: URL;
  try {
    url = new URL(matches[0]![1]!);
  } catch {
    throw invalid();
  }
  if (
    url.origin !== origin ||
    url.pathname !== `/api/v1${path}` ||
    url.username ||
    url.password ||
    url.hash
  )
    throw invalid();
  for (const [key, value] of url.searchParams) {
    // Only users.groups omits limit; Okta defaults that endpoint to 200.
    const expected = query.get(key) ?? (key === "limit" ? "200" : null);
    if (url.searchParams.getAll(key).length !== 1 || (key !== "after" && expected !== value))
      throw invalid();
  }
  const after = url.searchParams.get("after");
  if (!after || after.length > 16384 || after === query.get("after")) throw invalid();
  return after;
}
function list<I extends z.ZodType, R extends z.ZodType>(
  name: string,
  input: I,
  row: R,
  route: (i: z.output<I>) => string,
  parameters: (i: z.output<I>) => URLSearchParams,
  example: z.JSONType,
) {
  const output = z.object({
    items: z.array(row),
    pagination: z.object({ nextAfter: z.string().optional() }),
  });
  return defineOperation({
    name: `okta.${name}`,
    contractMajor: 1,
    description: `Read Okta ${name} in the operator-bound organisation`,
    requirements: {
      authentication: ["client_credentials"],
      credentialPlacements: ["bearer"],
      ownership: ["shared"],
      connection: true,
    },
    options,
    input,
    output,
    example,
    errors: [
      "okta-http-error",
      "okta-rate-limited",
      "okta-invalid-response",
      "okta-response-too-large",
    ],
    async run(context) {
      const path = route(context.input),
        query = parameters(context.input);
      const response = await context.upstream.request({
        host: `${context.options.orgOrigin}/api/v1`,
        path: path + (query.size ? `?${query}` : ""),
        method: "GET",
        headers: [
          ["accept", "application/json"],
          ["content-type", "application/json; okta-response=omitCredentials,omitCredentialsLinks"],
        ],
      });
      if (response.status === 429) {
        response.body.destroy();
        const header = (key: string) =>
          response.headers.find(([k]) => k.toLowerCase() === key)?.[1];
        const raw = header("retry-after"),
          reset = header("x-rate-limit-reset");
        let wait =
          raw && /^\d+$/.test(raw)
            ? Number(raw)
            : reset && /^\d+$/.test(reset)
              ? Math.max(0, Number(reset) - Math.floor(Date.now() / 1000))
              : undefined;
        if (wait !== undefined && !Number.isSafeInteger(wait)) wait = undefined;
        throw new ServiceError(429, "okta-rate-limited", "Okta rate limit reached", {
          upstream: "may-have-been-sent",
          upstreamStatus: 429,
          ...(wait === undefined ? {} : { retryAfterSeconds: wait }),
        });
      }
      const body = await readProviderJson(response, "Okta");
      const rawEvents = name === "sign-ins.list" ? z.array(event).safeParse(body) : undefined;
      if (rawEvents && !rawEvents.success) throw invalid();
      const normalized = rawEvents?.success
        ? rawEvents.data.map((e) => ({
            ...e,
            normalizedOutcome:
              e.outcome?.result === "SUCCESS"
                ? "success"
                : e.outcome?.result === "FAILURE"
                  ? "failure"
                  : e.outcome?.result === "DENY"
                    ? "blocked"
                    : "other",
          }))
        : body;
      const parsed = z.array(row).safeParse(normalized);
      if (!parsed.success) throw invalid();
      const after = nextAfter(response.headers, context.options.orgOrigin, path, query);
      return {
        items: parsed.data as z.input<R>[],
        pagination: after === undefined ? {} : { nextAfter: after },
      };
    },
  });
}
const paging = (i: { after?: string | undefined; limit: number }) =>
  new URLSearchParams({ limit: String(i.limit), ...(i.after ? { after: i.after } : {}) });
const logs = z
  .strictObject(window)
  .refine((i) => Date.parse(i.since) < Date.parse(i.until), "since must precede until");
const logQuery = (i: z.output<typeof logs>) => {
  const q = paging(i);
  if (!i.after) q.set("since", i.since);
  q.set("until", i.until);
  q.set("sortOrder", "ASCENDING");
  return q;
};
export const oktaProvider: ProviderPackage = {
  id: "okta",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    list("system-log.list", logs, event, () => "/logs", logQuery, {
      since: "2026-11-01T00:00:00Z",
      until: "2026-11-02T00:00:00Z",
    }),
    list(
      "sign-ins.list",
      logs,
      event.extend({ normalizedOutcome: z.enum(["success", "failure", "blocked", "other"]) }),
      () => "/logs",
      (i) => {
        const q = logQuery(i);
        q.set(
          "filter",
          'eventType eq "user.session.start" or eventType eq "user.authentication.sso"',
        );
        return q;
      },
      { since: "2026-11-01T00:00:00Z", until: "2026-11-02T00:00:00Z" },
    ),
    list(
      "users.list",
      z.strictObject({ ...page, status: status.optional() }),
      user,
      () => "/users",
      (i) => {
        const q = paging(i);
        if (i.status) q.set("filter", `status eq "${i.status}"`);
        return q;
      },
      {},
    ),
    list(
      "groups.list",
      z.strictObject(page),
      group,
      () => "/groups",
      (i) => {
        const q = paging(i);
        q.set("expand", "stats");
        return q;
      },
      {},
    ),
    list(
      "groups.members",
      z.strictObject({ ...page, groupId: id }),
      user,
      (i) => `/groups/${i.groupId}/users`,
      paging,
      { groupId: "00gExample" },
    ),
    list(
      "users.groups",
      z.strictObject({
        userId: id,
        after: page.after,
        limit: page.limit.removeDefault().optional(),
      }),
      group,
      (i) => `/users/${i.userId}/groups`,
      (i) =>
        new URLSearchParams({
          ...(i.after ? { after: i.after } : {}),
          ...(i.limit === undefined ? {} : { limit: String(i.limit) }),
        }),
      { userId: "00uExample" },
    ),
  ],
};
