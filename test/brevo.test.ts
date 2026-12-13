import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type {
  ConnectionDefinition,
  OutgoingRequest,
  StoredCredential,
} from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { brevoProvider } from "../src/extensions/brevo/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/brevo-api-key.json", import.meta.url), "utf8"),
);
const checked = validateDefinition(
  { ...template.definition, id: "brevo-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [brevoProvider] });
const campaign = {
  id: 12,
  name: "Newsletter",
  status: "sent",
  type: "classic",
  statistics: {
    globalStats: { sent: 10, delivered: 9, opensRate: 22.5 },
    linksStats: { "https://private.invalid": { nbClick: 2 } },
  },
  htmlContent: "private",
  sender: { email: "private@example.invalid" },
  recipients: { lists: [1] },
};
const fixtures: Record<string, { path: string; body: unknown }> = {
  "campaigns.list": { path: "/emailCampaigns", body: { campaigns: [campaign], count: 1 } },
  "campaigns.report": { path: "/emailCampaigns/12", body: campaign },
  "transactional.aggregate": {
    path: "/smtp/statistics/aggregatedReport",
    body: { range: "2026-01-01|2026-01-07", requests: 10, delivered: 9, uniqueOpens: 3 },
  },
  "transactional.daily": {
    path: "/smtp/statistics/reports",
    body: { reports: [{ date: "2026-01-01", requests: 10, delivered: 9 }] },
  },
};
function op(name: string) {
  const r = registry.resolve(
    `brevo.${name}`,
    { contractMajor: 1, enabled: true, options: {} },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const descriptor of brevoProvider.operations)
  test(`${descriptor.name} real template wire and projection`, async () => {
    const name = descriptor.name.slice(6),
      o = op(name);
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, "GET");
          assert.equal(req.host, "https://api.brevo.com/v3");
          const url = destination(definition, req.path, req.host).url;
          assert.equal(url.pathname, `/v3${fixtures[name]!.path}`);
          if (name.startsWith("campaigns.")) {
            assert.equal(url.searchParams.get("statistics"), "globalStats");
            assert.equal(url.searchParams.get("excludeHtmlContent"), "true");
          }
          if (name === "campaigns.list") assert.equal(url.searchParams.get("status"), "sent");
          return response(fixtures[name]!.body);
        },
      },
    });
    o.output.parse(result);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(result).includes("private"), false);
    if (name.startsWith("transactional."))
      assert.deepEqual((result as { result: unknown }).result, fixtures[name]!.body);
  });
test("daily pagination is a candidate while campaign total can confirm final page", async () => {
  for (const name of ["campaigns.list", "transactional.daily"]) {
    const o = op(name);
    const result = await o.run({
      input: o.input.parse({ ...(o.example as object), limit: 1, offset: 0 }),
      options: o.options.parse({}),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response(fixtures[name]!.body);
        },
      },
    });
    assert.equal(
      (result as { nextOffset: unknown }).nextOffset,
      name === "campaigns.list" ? null : 1,
    );
  }
});
test("explicit windows reject reversed/oversized ranges and UTC offsets compare chronologically", () => {
  const o = op("transactional.aggregate");
  assert.equal(
    o.input.safeParse({ startDate: "2026-01-08", endDate: "2026-01-01" }).success,
    false,
  );
  assert.equal(
    o.input.safeParse({ startDate: "2026-01-01", endDate: "2026-04-01" }).success,
    false,
  );
  assert.equal(
    op("transactional.daily").input.safeParse({ startDate: "2026-01-01", endDate: "2026-02-01" })
      .success,
    false,
  );
  assert.equal(
    op("campaigns.list").input.safeParse({
      startDate: "2026-01-01T01:00:00+02:00",
      endDate: "2026-01-01T00:00:00Z",
    }).success,
    true,
  );
});
test("safe malformed/identity/HTTP/throttling failures without replay", async () => {
  const o = op("campaigns.report");
  for (const [status, body, code] of [
    [200, {}, "brevo-invalid-response"],
    [200, { ...campaign, id: 13 }, "brevo-invalid-response"],
    [403, { message: "private" }, "brevo-http-error"],
    [429, { message: "private" }, "brevo-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      o.run({
        input: o.input.parse(o.example),
        options: o.options.parse({}),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response(body, status);
          },
        },
      }),
      (e: unknown) => {
        assert.equal((e as { code: string }).code, code);
        assert.equal(String(e).includes("private"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
test("API key goes only to its exact header and saved base", () => {
  const req = { method: "GET", target: "/", headers: [] } as OutgoingRequest;
  placeCredential(req, template.definition.credentialPlacement, {
    input: { kind: "token", value: "synthetic" },
  } as StoredCredential);
  assert.deepEqual(req.headers, [["api-key", "synthetic"]]);
  assert.throws(() => destination(definition, "/emailCampaigns", "https://untrusted.invalid/v3"));
  assert.equal(op("campaigns.report").input.safeParse({ campaignId: -1 }).success, false);
});

test("Brevo bindings require the selected v3 base rather than a child endpoint", () => {
  for (const operation of brevoProvider.operations) {
    const binding = { contractMajor: 1, enabled: true, options: {} };
    for (const host of ["https://api.brevo.com/v2", "https://api.brevo.com/v3/emailCampaigns"]) {
      const excluded = {
        ...definition,
        apiHosts: [host],
        operations: { [operation.name]: binding },
      };
      assert.deepEqual(registry.validateBindings(excluded).errors, [
        { path: `operations.${operation.name}`, rule: "operation-definition-requirements" },
      ]);
      const resolved = registry.resolve(operation.name, binding, excluded);
      assert.equal(resolved.ready, false);
      if (!resolved.ready) assert.equal(resolved.reason, "definition-requirements");
    }
    for (const host of ["https://api.brevo.com/v3", "https://api.brevo.com"]) {
      const compatible = {
        ...definition,
        apiHosts: [host],
        operations: { [operation.name]: binding },
      };
      assert.deepEqual(registry.validateBindings(compatible).errors, []);
      assert.ok(registry.resolve(operation.name, binding, compatible).ready);
    }
  }
});
