import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { klaviyoProvider, klaviyoRevision } from "../src/extensions/klaviyo/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const op = (name: string) => {
  const o = klaviyoProvider.operations.find((v) => v.name === name);
  assert.ok(o);
  return o;
};
const campaign = {
  type: "campaign",
  id: "01KCAMPAIGN",
  attributes: {
    definition: { name: "November", archived: false },
    created_at: "2026-11-01T00:00:00Z",
  },
};
const metric = {
  type: "metric",
  id: "AbCd12",
  attributes: { name: "Opened Email", integration: { name: "Klaviyo" } },
};
async function invoke(
  name: string,
  input: unknown,
  v: unknown,
  capture?: (r: ProviderRequest) => void,
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(v)]) };
      },
    },
  });
}
test("Klaviyo private key prefix and stable current revision differ from public site IDs/legacy campaign contracts", () => {
  new Extensions({ providerPackages: [klaviyoProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/klaviyo.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const r = { target: "/metrics", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "token", value: "fixture-private" },
  });
  assert.deepEqual(r.headers, [["Authorization", "Klaviyo-API-Key fixture-private"]]);
  assert.equal(klaviyoRevision, "2026-10-15");
});
test("Klaviyo normal six contracts use omnichannel definitions, actual message status and bounded event-time aggregates", async () => {
  const calls: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => calls.push(r);
  await invoke("klaviyo.campaigns.list", {}, { data: [campaign], links: { next: null } }, capture);
  await invoke("klaviyo.campaigns.get", { campaignId: campaign.id }, { data: campaign }, capture);
  const messages = await invoke(
    "klaviyo.campaign-messages.list",
    { campaignId: campaign.id },
    {
      data: [
        {
          type: "campaign-message",
          id: "message-1",
          attributes: {
            definition: {
              name: "Email",
              status: "SCHEDULED",
              send_options: { private: "removed" },
            },
          },
        },
      ],
      links: { next: null },
    },
    capture,
  );
  assert.ok(!JSON.stringify(messages).includes("private"));
  await invoke("klaviyo.metrics.list", {}, { data: [metric], links: { next: null } }, capture);
  await invoke("klaviyo.metrics.get", { metricId: metric.id }, { data: metric }, capture);
  const aggregate = await invoke(
    "klaviyo.metrics.aggregate",
    {
      metricId: metric.id,
      from: "2026-11-01T00:00:00Z",
      to: "2026-11-02T00:00:00Z",
      measurements: ["count"],
      by: ["$message"],
    },
    {
      data: {
        type: "metric-aggregate",
        id: "ephemeral",
        attributes: {
          dates: ["2026-11-01T00:00:00Z"],
          data: [{ dimensions: ["message-1"], measurements: { count: [12] } }],
        },
      },
    },
    capture,
  );
  assert.equal((aggregate as { limitReached: boolean }).limitReached, false);
  assert.equal(calls.length, 6);
  assert.ok(
    calls.every(
      (r) =>
        r.host === "https://a.klaviyo.com/api" &&
        r.headers?.some(([k, v]) => k === "revision" && v === klaviyoRevision),
    ),
  );
  assert.equal(calls[5]!.method, "POST");
  assert.equal(calls[5]!.path, "/metric-aggregates");
  assert.deepEqual(JSON.parse(String(calls[5]!.body)), {
    data: {
      type: "metric-aggregate",
      attributes: {
        metric_id: "AbCd12",
        measurements: ["count"],
        interval: "day",
        page_size: 100,
        by: ["$message"],
        filter: [
          "greater-or-equal(datetime,2026-11-01T00:00:00)",
          "less-than(datetime,2026-11-02T00:00:00)",
        ],
        timezone: "UTC",
      },
    },
  });
  assert.equal(
    new URL(calls[2]!.path, "https://unit.invalid").searchParams.get("filter"),
    'equals(campaign.id,"01KCAMPAIGN")',
  );
});
test("Klaviyo validates provider next links before output and use while preserving opaque cursors", async () => {
  const params = new URLSearchParams({
    "fields[campaign]": "definition.name,definition.archived,created_at,updated_at",
    "page[size]": "50",
    "page[cursor]": "opaque+/=",
  });
  const next = `https://a.klaviyo.com/api/campaigns?${params}`;
  const first = await invoke("klaviyo.campaigns.list", {}, { data: [campaign], links: { next } });
  assert.equal((first as { nextCursor: string }).nextCursor, next);
  let request: ProviderRequest | undefined;
  await invoke(
    "klaviyo.campaigns.list",
    { cursor: next },
    { data: [], links: { next: null } },
    (r) => {
      request = r;
    },
  );
  assert.equal(
    new URL(request!.path, "https://unit.invalid").searchParams.get("page[cursor]"),
    "opaque+/=",
  );
  for (const bad of [
    next.replace("a.klaviyo.com", "evil.example"),
    next.replace("/campaigns?", "/profiles?"),
    next + "&include=campaign-messages",
  ]) {
    await assert.rejects(
      invoke("klaviyo.campaigns.list", { cursor: bad }, { data: [], links: { next: null } }),
      { code: "invalid-input" },
    );
    await assert.rejects(invoke("klaviyo.campaigns.list", {}, { data: [], links: { next: bad } }), {
      code: "provider-invalid-response",
    });
  }
});
test("Klaviyo aggregation bounds, mismatched details and logical errors never become partial silent success", async () => {
  assert.equal(
    op("klaviyo.metrics.aggregate").input.safeParse({
      metricId: "AbCd12",
      from: "2026-01-01T00:00:00Z",
      to: "2026-11-01T00:00:00Z",
      measurements: ["count"],
    }).success,
    false,
  );
  await assert.rejects(
    invoke("klaviyo.campaigns.get", { campaignId: "other" }, { data: campaign }),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(invoke("klaviyo.metrics.list", {}, { errors: [{ detail: "private" }] }), {
    code: "klaviyo-api-error",
  });
});
test("Klaviyo API rate limits issue one call without scheduling or revision fallback", async () => {
  let calls = 0;
  await assert.rejects(
    invoke("klaviyo.metrics.list", {}, { errors: [{ detail: "private" }] }, () => calls++, 429),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
