import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  apiBase: z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]*\.chargebee\.com\/api\/v2$/),
});
const page = z.strictObject({
  limit: z.int().min(1).max(100).default(20),
  offset: z.string().min(1).max(1000).optional(),
});
const base = {
  id: z.string(),
  created_at: z.int().optional(),
  updated_at: z.int().optional(),
  resource_version: z.int().optional(),
  deleted: z.boolean().optional(),
};
const customer = z.object({
  ...base,
  auto_collection: z.string().optional(),
  preferred_currency_code: z.string().optional(),
});
const subscription = z.object({
  ...base,
  customer_id: z.string(),
  status: z.string(),
  currency_code: z.string().optional(),
  current_term_start: z.int().optional(),
  current_term_end: z.int().optional(),
  cancelled_at: z.int().optional(),
  plan_id: z.string().optional(),
  plan_quantity: z.int().optional(),
  subscription_items: z
    .array(
      z.object({
        item_price_id: z.string(),
        item_type: z.string().optional(),
        quantity: z.int().optional(),
        unit_price: z.int().optional(),
        amount: z.int().optional(),
        quantity_in_decimal: z.string().optional(),
        unit_price_in_decimal: z.string().optional(),
        amount_in_decimal: z.string().optional(),
      }),
    )
    .optional(),
});
const invoice = z.object({
  ...base,
  customer_id: z.string(),
  subscription_id: z.string().optional(),
  status: z.string(),
  currency_code: z.string(),
  date: z.int().optional(),
  total: z.int().optional(),
  amount_paid: z.int().optional(),
  amount_due: z.int().optional(),
  credits_applied: z.int().optional(),
  write_off_amount: z.int().optional(),
  paid_at: z.int().optional(),
});
const credit = z.object({
  ...base,
  customer_id: z.string(),
  reference_invoice_id: z.string().optional(),
  subscription_id: z.string().optional(),
  type: z.string(),
  status: z.string(),
  currency_code: z.string(),
  date: z.int().optional(),
  total: z.int().optional(),
  amount_allocated: z.int().optional(),
  amount_refunded: z.int().optional(),
  amount_available: z.int().optional(),
});
function list<O extends z.ZodType>(entity: string, field: string, row: O) {
  const output = z.object({
    results: z.array(row).max(100),
    nextOffset: z.string().max(1000).nullable(),
  });
  return defineOperation({
    name: `chargebee.${entity.replaceAll("_", "-")}.list`,
    contractMajor: 1,
    description:
      "Read one Chargebee site-scoped billing page, retaining safe integer minor units and decimal strings without customer contacts or payment credentials.",
    requirements: {
      authentication: ["static"],
      credentialPlacements: ["basic-api-key"],
      connection: true,
    },
    options,
    input: page,
    output,
    example: { limit: 20 },
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(ctx) {
      const i = ctx.input;
      const q = new URLSearchParams({
        limit: String(i.limit),
        ...(i.offset ? { offset: i.offset } : {}),
      });
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host: ctx.options.apiBase,
          path: `/${entity}?${q}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const envelope = z
        .object({
          list: z.array(z.object({ [field]: row })).max(100),
          next_offset: z.string().min(1).max(1000).optional(),
        })
        .safeParse(raw);
      if (!envelope.success || envelope.data.list.length > i.limit)
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Unexpected Chargebee billing page",
          { upstream: "may-have-been-sent" },
        );
      return {
        results: envelope.data.list.map((v) => v[field]),
        nextOffset: envelope.data.next_offset ?? null,
      } as z.input<typeof output>;
    },
  });
}
export const chargebeeProvider: ProviderPackage = {
  id: "chargebee",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    list("customers", "customer", customer),
    list("subscriptions", "subscription", subscription),
    list("invoices", "invoice", invoice),
    list("credit_notes", "credit_note", credit),
  ],
};
