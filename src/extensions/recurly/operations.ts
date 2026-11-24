import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";
export const recurlyAccept = "application/vnd.recurly.v2021-02-25+json";
const options = z.strictObject({ region: z.enum(["us", "eu"]) });
const input = z
  .strictObject({
    beginTime: z.iso.datetime(),
    endTime: z.iso.datetime(),
    limit: z.int().min(1).max(200).default(20),
    nextPage: z.string().min(1).max(20000).optional(),
  })
  .refine((i) => {
    const d = Date.parse(i.endTime) - Date.parse(i.beginTime);
    return d > 0 && d <= 31 * 86400000;
  });
const common = {
  id: z.string(),
  uuid: z.string().optional(),
  state: z.string(),
  currency: z.string(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  account: z.object({ id: z.string() }).optional(),
  subtotal: z.number().finite().optional(),
  total: z.number().finite().optional(),
};
const subscription = z.object({
  ...common,
  quantity: z.int().optional(),
  unit_amount: z.number().finite().optional(),
  current_period_started_at: z.string().nullable().optional(),
  current_period_ends_at: z.string().nullable().optional(),
  activated_at: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
});
const invoice = z.object({
  ...common,
  number: z.string().optional(),
  type: z.string().optional(),
  balance: z.number().finite().optional(),
  paid: z.number().finite().optional(),
  due_at: z.string().nullable().optional(),
  closed_at: z.string().nullable().optional(),
  tax: z.number().finite().optional(),
  discount: z.number().finite().optional(),
});
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected Recurly reporting page or continuation boundary",
    { upstream: "may-have-been-sent" },
  );
}
function list<O extends z.ZodType>(entity: string, row: O) {
  const output = z.object({
    data: z.array(row).max(200),
    has_more: z.boolean(),
    nextPage: z.string().nullable(),
  });
  return defineOperation({
    name: `recurly.${entity}.list`,
    contractMajor: 1,
    description:
      "Read one site-key-scoped Recurly billing page with fixed version, compact metadata and same-origin/resource/query continuation.",
    requirements: {
      authentication: ["static"],
      credentialPlacements: ["basic-api-key"],
      connection: true,
    },
    options,
    input,
    output,
    example: { beginTime: "2026-11-01T00:00:00Z", endTime: "2026-11-02T00:00:00Z", limit: 20 },
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(ctx) {
      const host =
        ctx.options.region === "us" ? "https://v3.recurly.com" : "https://v3.eu.recurly.com";
      const i = ctx.input;
      const q = new URLSearchParams({
        limit: String(i.limit),
        order: "asc",
        sort: "updated_at",
        begin_time: i.beginTime,
        end_time: i.endTime,
      });
      function continuation(value: string, fromProvider: boolean) {
        const failure = () =>
          fromProvider
            ? invalid()
            : new ServiceError(
                400,
                "invalid-request",
                "Invalid Recurly continuation for this report",
                { upstream: "not-sent" },
              );
        let u: URL;
        try {
          u = new URL(value, host);
        } catch {
          throw failure();
        }
        if (u.origin !== host || u.pathname !== `/${entity}` || u.hash || u.username || u.password)
          throw failure();
        const cursor = u.searchParams.get("cursor");
        if (!cursor || u.searchParams.getAll("cursor").length !== 1) throw failure();
        for (const [key, val] of u.searchParams) {
          if (key !== "cursor" && (q.get(key) !== val || u.searchParams.getAll(key).length !== 1))
            throw failure();
        }
        // Some continuation links contain only the cursor. Reapply all report filters locally.
        const query = new URLSearchParams(q);
        query.set("cursor", cursor);
        return u.pathname + "?" + query;
      }
      const path = i.nextPage ? continuation(i.nextPage, false) : `/${entity}?${q}`;
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path,
          method: "GET",
          headers: [["accept", recurlyAccept]],
        }),
      );
      const p = z
        .object({
          object: z.literal("list"),
          has_more: z.boolean(),
          next: z.string().nullish(),
          data: z.array(row).max(200),
        })
        .safeParse(raw);
      if (!p.success || p.data.data.length > i.limit || (p.data.has_more && !p.data.next))
        throw invalid();
      const nextPage = p.data.has_more ? continuation(p.data.next!, true) : null;
      if (nextPage === path) throw invalid();
      return {
        data: p.data.data,
        has_more: p.data.has_more,
        nextPage,
      } as z.input<typeof output>;
    },
  });
}
export const recurlyProvider: ProviderPackage = {
  id: "recurly",
  version: "1.0.0",
  apiMajor: 1,
  operations: [list("subscriptions", subscription), list("invoices", invoice)],
};
