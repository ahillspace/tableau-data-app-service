import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const stripeApiVersion = "2026-11-18.endive";
const host = "https://api.stripe.com";
// Stripe products can have merchant-supplied IDs instead of a generated prod_ prefix.
const productId = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.split(/[\\/]/).some((part) => part === "." || part === "..") &&
      !/[\u0000-\u001f\u007f]/.test(value) &&
      !/^[a-z][a-z0-9+.-]*:\/\//i.test(value),
  );
const chargeId = z.string().regex(/^(?:ch|py)_[A-Za-z0-9]+$/);
function id(prefix: string) {
  if (prefix === "prod") return productId;
  if (prefix === "ch") return chargeId;
  return z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9]+$`));
}
const opaqueId = z.string().regex(/^[A-Za-z]+_[A-Za-z0-9]+$/);
const reference = z.union([productId, z.object({ id: productId })]);
const amount = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const currency = z.string().regex(/^[a-z]{3}$/);
const range = z.union([
  timestamp,
  z.strictObject({
    gt: timestamp.optional(),
    gte: timestamp.optional(),
    lt: timestamp.optional(),
    lte: timestamp.optional(),
  }),
]);
const options = z.strictObject({ stripeAccount: id("acct").optional() });
const common = { created: timestamp.optional(), livemode: z.boolean().optional() };
const price = z.object({
  id: id("price"),
  object: z.literal("price"),
  ...common,
  active: z.boolean().optional(),
  currency,
  product: reference.optional(),
  type: z.string().optional(),
  billing_scheme: z.string().optional(),
  unit_amount: amount.nullable().optional(),
  unit_amount_decimal: z.string().nullable().optional(),
  nickname: z.string().nullable().optional(),
  lookup_key: z.string().nullable().optional(),
  recurring: z
    .object({
      interval: z.string(),
      interval_count: z.number().int().positive().optional(),
      usage_type: z.string().optional(),
      trial_period_days: z.number().int().nullable().optional(),
    })
    .nullable()
    .optional(),
});
const profiles = [
  {
    name: "customers",
    path: "customers",
    prefix: "cus",
    object: z.object({
      id: id("cus"),
      object: z.literal("customer"),
      ...common,
      name: z.string().nullable().optional(),
      email: z.string().nullable().optional(),
      currency: currency.nullable().optional(),
      balance: amount.optional(),
      delinquent: z.boolean().optional(),
      deleted: z.boolean().optional(),
    }),
    filters: { email: z.string().optional() },
  },
  {
    name: "invoices",
    path: "invoices",
    prefix: "in",
    object: z.object({
      id: id("in"),
      object: z.literal("invoice"),
      ...common,
      customer: reference.nullable().optional(),
      number: z.string().nullable().optional(),
      status: z.string().nullable().optional(),
      currency,
      subtotal: amount.optional(),
      total: amount.optional(),
      amount_due: amount.optional(),
      amount_paid: amount.optional(),
      amount_remaining: amount.optional(),
      amount_overpaid: amount.optional(),
      collection_method: z.string().optional(),
      billing_reason: z.string().nullable().optional(),
      period_start: timestamp.optional(),
      period_end: timestamp.optional(),
      due_date: timestamp.nullable().optional(),
      attempt_count: z.number().int().nonnegative().optional(),
      status_transitions: z
        .object({
          finalized_at: timestamp.nullable().optional(),
          marked_uncollectible_at: timestamp.nullable().optional(),
          paid_at: timestamp.nullable().optional(),
          voided_at: timestamp.nullable().optional(),
        })
        .optional(),
      parent: z
        .object({
          type: z.string(),
          subscription_details: z.object({ subscription: reference }).nullable().optional(),
        })
        .nullable()
        .optional(),
    }),
    filters: {
      customer: id("cus").optional(),
      subscription: id("sub").optional(),
      collection_method: z.enum(["charge_automatically", "send_invoice"]).optional(),
      status: z.enum(["draft", "open", "paid", "uncollectible", "void"]).optional(),
    },
  },
  {
    name: "subscriptions",
    path: "subscriptions",
    prefix: "sub",
    object: z.object({
      id: id("sub"),
      object: z.literal("subscription"),
      ...common,
      customer: reference,
      currency,
      status: z.string(),
      collection_method: z.string().optional(),
      billing_cycle_anchor: timestamp.optional(),
      cancel_at_period_end: z.boolean().optional(),
      cancel_at: timestamp.nullable().optional(),
      canceled_at: timestamp.nullable().optional(),
      ended_at: timestamp.nullable().optional(),
      trial_start: timestamp.nullable().optional(),
      trial_end: timestamp.nullable().optional(),
      latest_invoice: reference.nullable().optional(),
      items: z
        .object({
          object: z.literal("list"),
          has_more: z.boolean(),
          data: z.array(
            z.object({
              id: id("si"),
              object: z.literal("subscription_item"),
              created: timestamp.optional(),
              quantity: z.number().int().nullable().optional(),
              current_period_start: timestamp.optional(),
              current_period_end: timestamp.optional(),
              price,
            }),
          ),
        })
        .optional(),
    }),
    filters: {
      customer: id("cus").optional(),
      price: id("price").optional(),
      status: z
        .enum([
          "active",
          "all",
          "canceled",
          "ended",
          "incomplete",
          "incomplete_expired",
          "past_due",
          "paused",
          "trialing",
          "unpaid",
        ])
        .optional(),
      current_period_start: range.optional(),
      current_period_end: range.optional(),
    },
  },
  {
    name: "charges",
    path: "charges",
    prefix: "ch",
    object: z.object({
      id: id("ch"),
      object: z.literal("charge"),
      ...common,
      amount,
      currency,
      amount_captured: amount.optional(),
      amount_refunded: amount.optional(),
      customer: reference.nullable().optional(),
      payment_intent: reference.nullable().optional(),
      balance_transaction: reference.nullable().optional(),
      status: z.string().optional(),
      paid: z.boolean().optional(),
      captured: z.boolean().optional(),
      refunded: z.boolean().optional(),
      disputed: z.boolean().optional(),
      failure_code: z.string().nullable().optional(),
    }),
    filters: { customer: id("cus").optional(), payment_intent: id("pi").optional() },
  },
  {
    name: "payment-intents",
    path: "payment_intents",
    prefix: "pi",
    object: z.object({
      id: id("pi"),
      object: z.literal("payment_intent"),
      ...common,
      amount,
      currency,
      amount_capturable: amount.optional(),
      amount_received: amount.optional(),
      status: z.string(),
      customer: reference.nullable().optional(),
      latest_charge: reference.nullable().optional(),
      canceled_at: timestamp.nullable().optional(),
      cancellation_reason: z.string().nullable().optional(),
      capture_method: z.string().optional(),
      confirmation_method: z.string().optional(),
    }),
    filters: { customer: id("cus").optional() },
  },
  {
    name: "balance-transactions",
    path: "balance_transactions",
    prefix: "txn",
    object: z.object({
      id: id("txn"),
      object: z.literal("balance_transaction"),
      created: timestamp.optional(),
      amount,
      currency,
      fee: amount.optional(),
      net: amount.optional(),
      available_on: timestamp.optional(),
      status: z.string().optional(),
      type: z.string().optional(),
      reporting_category: z.string().optional(),
      source: reference.nullable().optional(),
      exchange_rate: z.number().nullable().optional(),
      fee_details: z
        .array(
          z.object({
            amount,
            currency,
            type: z.string(),
            application: reference.nullable().optional(),
          }),
        )
        .optional(),
    }),
    filters: {
      currency: currency.optional(),
      payout: id("po").optional(),
      source: opaqueId.optional(),
    },
  },
  {
    name: "payouts",
    path: "payouts",
    prefix: "po",
    object: z.object({
      id: id("po"),
      object: z.literal("payout"),
      ...common,
      amount,
      currency,
      arrival_date: timestamp.optional(),
      status: z.string(),
      automatic: z.boolean().optional(),
      method: z.string().optional(),
      type: z.string().optional(),
      balance_transaction: reference.nullable().optional(),
      failure_balance_transaction: reference.nullable().optional(),
      failure_code: z.string().nullable().optional(),
      reconciliation_status: z.string().optional(),
    }),
    filters: {
      arrival_date: range.optional(),
      status: z.enum(["pending", "paid", "failed", "canceled", "in_transit"]).optional(),
    },
  },
  {
    name: "products",
    path: "products",
    prefix: "prod",
    object: z.object({
      id: id("prod"),
      object: z.literal("product"),
      ...common,
      name: z.string(),
      active: z.boolean(),
      default_price: reference.nullable().optional(),
      shippable: z.boolean().nullable().optional(),
      updated: timestamp.optional(),
    }),
    filters: { active: z.boolean().optional(), shippable: z.boolean().optional() },
  },
  {
    name: "prices",
    path: "prices",
    prefix: "price",
    object: price,
    filters: {
      active: z.boolean().optional(),
      currency: currency.optional(),
      product: id("prod").optional(),
      type: z.enum(["recurring", "one_time"]).optional(),
      lookup_keys: z.array(z.string()).min(1).max(10).optional(),
      recurring: z
        .strictObject({
          interval: z.enum(["day", "week", "month", "year"]).optional(),
          usage_type: z.enum(["licensed", "metered"]).optional(),
        })
        .optional(),
    },
  },
];

function query(value: Record<string, unknown>) {
  const parameters = new URLSearchParams();
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (Array.isArray(item)) {
      for (const entry of item) parameters.append(`${key}[]`, String(entry));
    } else if (item && typeof item === "object") {
      for (const [name, entry] of Object.entries(item))
        if (entry !== undefined) parameters.set(`${key}[${name}]`, String(entry));
    } else {
      parameters.set(key, String(item));
    }
  }
  return parameters.size ? `?${parameters}` : "";
}
const rateReasons = new Set([
  "global-rate",
  "endpoint-rate",
  "global-concurrency",
  "endpoint-concurrency",
  "resource-specific",
]);

function operation(profile: (typeof profiles)[number], list: boolean) {
  const shape: Record<string, z.ZodType> = list
    ? {
        limit: z.number().int().min(1).max(100).optional(),
        starting_after: id(profile.prefix).optional(),
        ending_before: id(profile.prefix).optional(),
        created: range.optional(),
        ...profile.filters,
      }
    : { id: id(profile.prefix) };
  const input = z.strictObject(shape).superRefine((value, context) => {
    if (value.starting_after !== undefined && value.ending_before !== undefined)
      context.addIssue({
        code: "custom",
        path: ["ending_before"],
        message: "Stripe cursors are mutually exclusive",
      });
  });
  // Object schemas intentionally strip unlisted fields, including expanded credentials and URLs.
  const output = list
    ? z.object({ object: z.literal("list"), has_more: z.boolean(), data: z.array(profile.object) })
    : profile.object;
  return defineOperation({
    name: `stripe.${profile.name}.${list ? "list" : "get"}`,
    contractMajor: 1,
    description: `Read ${list ? "one page of up to 100" : "one"} Stripe ${profile.name} reporting ${list ? "records" : "record"}. Explicit allowlisted fields only; amounts retain native minor units and currency. No automatic pagination or retries. API ${stripeApiVersion}.`,
    requirements: { apiHosts: [host], authentication: ["static"], connection: true },
    options,
    input,
    output,
    example: list ? {} : { id: `${profile.prefix}_example` },
    errors: [
      "stripe-rate-limited",
      "stripe-busy",
      "stripe-http-error",
      "stripe-invalid-response",
      "stripe-response-too-large",
    ],
    async run(context) {
      const response = await context.upstream.request({
        host,
        method: "GET",
        path: `/v1/${profile.path}${list ? query(context.input) : `/${encodeURIComponent(String(context.input.id))}`}`,
        headers: [
          ["accept", "application/json"],
          ["stripe-version", stripeApiVersion],
          ...(context.options.stripeAccount
            ? [["stripe-account", context.options.stripeAccount] as [string, string]]
            : []),
        ],
      });
      if (response.status === 429) {
        response.body.destroy();
        const reason = response.headers.find(
          ([key]) => key.toLowerCase() === "stripe-rate-limited-reason",
        )?.[1];
        const known = reason !== undefined && rateReasons.has(reason);
        const value = response.headers.find(([key]) => key.toLowerCase() === "retry-after")?.[1];
        const seconds = value && /^\d+$/.test(value) ? Number(value) : undefined;
        throw new ServiceError(
          429,
          known ? "stripe-rate-limited" : "stripe-busy",
          known
            ? `Stripe limited this request (${reason}); the operation was not retried`
            : "Stripe returned a busy response; the operation was not retried",
          {
            upstream: "may-have-been-sent",
            ...(seconds !== undefined && Number.isSafeInteger(seconds)
              ? { retryAfterSeconds: seconds }
              : {}),
          },
        );
      }
      const value = await readProviderJson(response, "Stripe");
      const result = output.safeParse(value);
      if (!result.success)
        throw new ServiceError(
          502,
          "stripe-invalid-response",
          "Stripe returned an unexpected reporting envelope",
          { upstream: "may-have-been-sent" },
        );
      return result.data;
    },
  });
}

export const stripeProvider: ProviderPackage = {
  id: "stripe",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: profiles.flatMap((profile) => [operation(profile, true), operation(profile, false)]),
};
