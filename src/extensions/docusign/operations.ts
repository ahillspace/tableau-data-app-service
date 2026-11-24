import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const empty = z.strictObject({});
const discoveryOptions = z.strictObject({ environment: z.enum(["demo", "production"]) });
const options = z.strictObject({
  apiOrigin: z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]*\.docusign\.net$/),
  accountId: z.uuid(),
});
const envelopeId = z.uuid();
const envelope = z.object({
  envelopeId,
  status: z.string(),
  createdDateTime: z.string().optional(),
  lastModifiedDateTime: z.string().optional(),
  statusChangedDateTime: z.string().optional(),
  sentDateTime: z.string().optional(),
  deliveredDateTime: z.string().optional(),
  signedDateTime: z.string().optional(),
  completedDateTime: z.string().optional(),
  declinedDateTime: z.string().optional(),
  voidedDateTime: z.string().optional(),
});
const offset = z.string().regex(/^\d{1,15}$/);
const listInput = z
  .strictObject({
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    count: z.int().min(1).max(100).default(50),
    startPosition: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
    status: z
      .enum([
        "completed",
        "created",
        "declined",
        "deleted",
        "delivered",
        "processing",
        "sent",
        "signed",
        "timedout",
        "voided",
      ])
      .optional(),
  })
  .refine((i) => {
    const d = Date.parse(i.to) - Date.parse(i.from);
    return d > 0 && d <= 31 * 86400000;
  });
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "DocuSign returned an unexpected account/envelope reporting response",
    { upstream: "may-have-been-sent" },
  );
}
function operation<I extends z.ZodType, O extends z.ZodType, W extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  options: W;
  example: z.JSONType;
  discovery?: boolean;
  path(i: z.output<I>, o: z.output<W>): string;
  project?(v: unknown, i: z.output<I>): unknown;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["authorization_code"], connection: true },
    input: c.input,
    output: c.output,
    options: c.options,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const o = context.options as z.output<typeof options> & z.output<typeof discoveryOptions>;
      const host = c.discovery
        ? `https://${o.environment === "demo" ? "account-d" : "account"}.docusign.com`
        : `${o.apiOrigin}/restapi/v2.1/accounts/${o.accountId}`;
      const v = await readProviderJson(
        await context.upstream.request({
          host,
          path: c.path(context.input, context.options),
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = c.output.safeParse(c.project ? c.project(v, context.input) : v);
      if (!p.success) throw invalid();
      return p.data as z.input<O>;
    },
  });
}
export const docusignProvider: ProviderPackage = {
  id: "docusign",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "docusign.accounts.list",
      description:
        "Setup-time OAuth userinfo account discovery; returned base_uri is data for operator review and is never followed.",
      input: empty,
      options: discoveryOptions,
      output: z.object({
        accounts: z.array(
          z.object({
            account_id: z.uuid(),
            account_name: z.string().optional(),
            is_default: z.boolean().optional(),
            base_uri: z.string(),
          }),
        ),
      }),
      example: {},
      discovery: true,
      path: () => "/oauth/userinfo",
    }),
    operation({
      name: "docusign.envelopes.list",
      description:
        "Read one explicit <=31-day status-change page in a fixed account, omitting recipients and subject content.",
      input: listInput,
      options,
      output: z.strictObject({
        envelopes: z.array(envelope),
        startPosition: offset,
        endPosition: offset,
        totalSetSize: offset,
        nextStartPosition: z.int().nullable(),
      }),
      example: { from: "2026-11-01T00:00:00Z", to: "2026-11-24T00:00:00Z" },
      path: (i) =>
        `/envelopes?${new URLSearchParams({ from_date: i.from, to_date: i.to, count: String(i.count), start_position: String(i.startPosition), ...(i.status === undefined ? {} : { status: i.status }) })}`,
      project: (v, i) => {
        const p = z
          .object({
            envelopes: z.array(envelope).optional(),
            startPosition: offset,
            endPosition: offset,
            totalSetSize: offset,
            nextUri: z.string().nullish(),
          })
          .safeParse(v);
        if (!p.success || (p.data.envelopes?.length ?? 0) > i.count) return null;
        const n = Number(p.data.endPosition) + 1;
        if (!Number.isSafeInteger(n)) return null;
        return {
          envelopes: p.data.envelopes ?? [],
          startPosition: p.data.startPosition,
          endPosition: p.data.endPosition,
          totalSetSize: p.data.totalSetSize,
          nextStartPosition: p.data.nextUri ? n : null,
        };
      },
    }),
    operation({
      name: "docusign.envelopes.get",
      description:
        "Read one envelope's provider status and timestamps, with no signer identities or raw document URLs.",
      input: z.strictObject({ envelopeId }),
      options,
      output: envelope,
      example: { envelopeId: "12345678-1234-4234-8234-123456789abc" },
      path: (i) => `/envelopes/${i.envelopeId}`,
      project: (v, i) => {
        const p = envelope.safeParse(v);
        return p.success && p.data.envelopeId === i.envelopeId ? p.data : null;
      },
    }),
    operation({
      name: "docusign.envelopes.audit",
      description:
        "Read audit-event records projected to Action/logTime field pairs only, omitting actor, email, IP and arbitrary text.",
      input: z.strictObject({ envelopeId }),
      options,
      output: z.object({
        auditEvents: z.array(
          z.object({
            eventFields: z.array(
              z.object({ name: z.enum(["Action", "logTime"]), value: z.string() }),
            ),
          }),
        ),
      }),
      example: { envelopeId: "12345678-1234-4234-8234-123456789abc" },
      path: (i) => `/envelopes/${i.envelopeId}/audit_events`,
      project: (v) => {
        const p = z
          .object({
            auditEvents: z.array(
              z.object({ eventFields: z.array(z.object({ name: z.string(), value: z.string() })) }),
            ),
          })
          .safeParse(v);
        return p.success
          ? {
              auditEvents: p.data.auditEvents.map((e) => ({
                eventFields: e.eventFields.filter(
                  (f) => f.name === "Action" || f.name === "logTime",
                ),
              })),
            }
          : null;
      },
    }),
  ],
};
