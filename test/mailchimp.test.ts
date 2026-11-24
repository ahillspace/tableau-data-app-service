import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { mailchimpProvider } from "../src/extensions/mailchimp/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const op = (name: string) => {
  const o = mailchimpProvider.operations.find((v) => v.name === name);
  assert.ok(o);
  return o;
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
    options: { dataCenter: "us19" },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(v)]) };
      },
    },
  });
}
test("Mailchimp key is sealed Basic password and the fixed data-center cannot become an arbitrary host", () => {
  new Extensions({ providerPackages: [mailchimpProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/mailchimp.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const r = { target: "/lists", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "basic", username: "reporting", password: "fixture-us19" },
  });
  assert.deepEqual(r.headers, [
    ["authorization", `Basic ${Buffer.from("reporting:fixture-us19").toString("base64")}`],
  ]);
  for (const dataCenter of ["us19.evil.example", "https://api.mailchimp.com", "../other"])
    assert.equal(op("mailchimp.audiences.list").options.safeParse({ dataCenter }).success, false);
});
test("Mailchimp six normal reads use regional origin, explicit field projections and offset paging", async () => {
  const calls: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => calls.push(r);
  await invoke(
    "mailchimp.audiences.list",
    { offset: 50 },
    { lists: [{ id: "aud1", name: "Audience", contact: { email: "private" } }], total_items: 51 },
    capture,
  );
  await invoke(
    "mailchimp.audiences.get",
    { audienceId: "aud1" },
    { id: "aud1", name: "Audience" },
    capture,
  );
  await invoke(
    "mailchimp.campaigns.list",
    { status: "sent", audienceId: "aud1" },
    { campaigns: [{ id: "cmp1", status: "sent", archive_url: "private" }], total_items: 1 },
    capture,
  );
  await invoke(
    "mailchimp.campaigns.get",
    { campaignId: "cmp1" },
    { id: "cmp1", status: "sending" },
    capture,
  );
  await invoke(
    "mailchimp.reports.list",
    {},
    { reports: [{ id: "cmp1", emails_sent: 10, opens: { open_rate: 0.5 } }], total_items: 1 },
    capture,
  );
  const report = await invoke(
    "mailchimp.reports.get",
    { campaignId: "cmp1" },
    {
      id: "cmp1",
      emails_sent: 10,
      clicks: { click_rate: 0.2 },
      share_report: { share_url: "private" },
    },
    capture,
  );
  assert.ok(!JSON.stringify(report).includes("private"));
  assert.equal(calls.length, 6);
  assert.ok(
    calls.every((r) => r.method === "GET" && r.host === "https://us19.api.mailchimp.com/3.0"),
  );
  const query = new URL(calls[0]!.path, "https://unit.invalid").searchParams;
  assert.equal(query.get("offset"), "50");
  assert.ok(query.get("fields")?.includes("lists.stats.member_count"));
  assert.equal(new URL(calls[2]!.path, "https://unit.invalid").searchParams.get("status"), "sent");
});
test("Mailchimp identity mismatches and invalid envelopes fail rather than returning another campaign", async () => {
  await assert.rejects(invoke("mailchimp.reports.get", { campaignId: "cmp1" }, { id: "other" }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(invoke("mailchimp.audiences.list", {}, { lists: [] }), {
    code: "provider-invalid-response",
  });
});
test("Mailchimp errors and HTTP429 never retry, send or switch data-center", async () => {
  let calls = 0;
  await assert.rejects(
    invoke("mailchimp.campaigns.list", {}, { detail: "private" }, () => calls++, 429),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
