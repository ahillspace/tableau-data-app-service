import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { z } from "zod";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { harvestProvider } from "../src/extensions/harvest/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = { accountId: 123, userAgent: "ReportingApp (ops@example.test)" };
const op = (name: string) => {
  const o = harvestProvider.operations.find((v) => v.name === name);
  assert.ok(o);
  return o;
};
const page = (key: string, items: unknown[], next: string | null = null) => ({
  [key]: items,
  per_page: 100,
  total_pages: 1,
  total_entries: items.length,
  page: 1,
  next_page: null,
  previous_page: null,
  links: { first: "https://not-returned.invalid", next, previous: null, last: null },
});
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
    options: o.options.parse(
      name === "harvest.accounts.list" ? { userAgent: options.userAgent } : options,
    ),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(v)]) };
      },
    },
  });
}
test("Harvest PAT uses sealed Bearer plus public account/User-Agent binding, distinct ID discovery", () => {
  new Extensions({ providerPackages: [harvestProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/harvest.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const r = { target: "/time_entries", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "token", value: "fixture" },
  });
  assert.deepEqual(r.headers, [["authorization", "Bearer fixture"]]);
  assert.equal(
    op("harvest.projects.list").options.safeParse({
      accountId: 123,
      userAgent: "bad\r\nAuthorization: x",
    }).success,
    false,
  );
  assert.equal(
    op("harvest.projects.list").options.safeParse({ ...options, token: "private" }).success,
    false,
  );
});
test("Harvest eight reporting contracts capture exact account headers and omit sensitive extras", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  const accounts = await invoke(
    "harvest.accounts.list",
    {},
    { accounts: [{ id: 123, name: "Account", product: "harvest" }], user: { email: "private" } },
    capture,
  );
  assert.ok(!JSON.stringify(accounts).includes("private"));
  await invoke(
    "harvest.projects.list",
    {},
    page("projects", [{ id: 42, name: "Report", hourly_rate: 100 }]),
    capture,
  );
  await invoke(
    "harvest.projects.get",
    { projectId: 42 },
    { id: 42, name: "Report", notes: "private" },
    capture,
  );
  await invoke(
    "harvest.clients.list",
    {},
    page("clients", [{ id: 5, name: "Client", address: "private" }]),
    capture,
  );
  await invoke(
    "harvest.users.list",
    {},
    page("users", [
      { id: 6, first_name: "A", last_name: "Person", email: "private", cost_rate: 99 },
    ]),
    capture,
  );
  await invoke(
    "harvest.time-entries.list",
    { from: "2026-11-01", to: "2026-11-24", projectId: 42 },
    page("time_entries", [{ id: 7, spent_date: "2026-11-01", hours: 2, notes: "private" }]),
    capture,
  );
  await invoke(
    "harvest.time-entries.get",
    { timeEntryId: 7 },
    { id: 7, spent_date: "2026-11-01", hours: 2 },
    capture,
  );
  await invoke(
    "harvest.reports.projects",
    { from: "2026-11-01", to: "2026-11-24" },
    page("results", [
      {
        project_id: 42,
        project_name: "Report",
        client_id: 5,
        client_name: "Client",
        total_hours: 2,
        billable_hours: 2,
        currency: "USD",
        billable_amount: 200,
      },
    ]),
    capture,
  );
  assert.equal(requests.length, 8);
  assert.equal(requests[0]!.host, "https://id.getharvest.com/api/v2");
  assert.equal(
    requests[0]!.headers?.some(([k]) => k === "Harvest-Account-Id"),
    false,
  );
  assert.ok(
    requests.every(
      (r) =>
        r.method === "GET" &&
        r.headers?.some(([k, v]) => k === "User-Agent" && v === options.userAgent),
    ),
  );
  assert.ok(
    requests
      .slice(1)
      .every(
        (r) =>
          r.host === "https://api.harvestapp.com/v2" &&
          r.headers?.some(([k, v]) => k === "Harvest-Account-Id" && v === "123"),
      ),
  );
  assert.equal(
    requests[5]!.path,
    "/time_entries?per_page=100&from=20261101&to=20261124&project_id=42",
  );
});
test("Harvest follows only provider page/cursor links with unchanged resource and filters", async () => {
  const next =
    "https://api.harvestapp.com/v2/projects?per_page=100&is_active=true&cursor=opaque%2B%2F%3D&ref=next_cursor";
  const result = (await invoke(
    "harvest.projects.list",
    {},
    { projects: [{ id: 42, name: "Report" }], page: null, per_page: 100, links: { next } },
  )) as { nextCursor: string; pagination: unknown };
  assert.deepEqual(result.pagination, {
    page: null,
    perPage: 100,
    totalPages: null,
    totalEntries: null,
  });
  assert.equal(result.nextCursor, next);
  let request: ProviderRequest | undefined;
  await invoke("harvest.projects.list", { cursor: next }, page("projects", []), (r) => {
    request = r;
  });
  assert.equal(
    new URL(request!.path, "https://unit.invalid").searchParams.get("cursor"),
    "opaque+/=",
  );
  assert.equal(op("harvest.projects.list").input.safeParse({ cursor: "" }).success, false);
  await assert.rejects(invoke("harvest.projects.list", {}, page("projects", [], "")), {
    code: "provider-invalid-response",
  });
  const pageNext = "https://api.harvestapp.com/v2/projects?per_page=100&is_active=true&page=2";
  await invoke("harvest.projects.list", { cursor: pageNext }, page("projects", []));
  for (const bad of [
    next.replace("api.harvestapp.com", "evil.example"),
    next.replace("/projects?", "/users?"),
    next.replace("is_active=true", "is_active=false"),
    next + "&account_id=999",
    next + "&page=2",
  ]) {
    await assert.rejects(invoke("harvest.projects.list", { cursor: bad }, page("projects", [])), {
      code: "invalid-input",
    });
    await assert.rejects(invoke("harvest.projects.list", {}, page("projects", [], bad)), {
      code: "provider-invalid-response",
    });
  }
});
test("Harvest date bounds and malformed pagination fail before misleading reporting success", async () => {
  assert.equal(
    op("harvest.reports.projects").input.safeParse({ from: "2025-01-01", to: "2026-01-02" })
      .success,
    false,
  );
  assert.equal(
    op("harvest.time-entries.list").input.safeParse({ from: "2026-11-24", to: "2026-11-01" })
      .success,
    false,
  );
  await assert.rejects(invoke("harvest.projects.list", {}, { projects: [] }), {
    code: "provider-invalid-response",
  });
});
test("Harvest rate-limit failures issue one call without pagination fallback or retry", async () => {
  let calls = 0;
  await assert.rejects(
    invoke("harvest.projects.list", {}, { error: "private" }, () => calls++, 429),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});

test("Harvest project hours preserve permission-dependent amounts and pagination", async () => {
  const input = { from: "2026-11-01", to: "2026-11-24" };
  const row = {
    project_id: 42,
    project_name: "Report",
    client_id: 5,
    client_name: "Client",
    total_hours: 2,
    billable_hours: 1,
  };
  const next =
    "https://api.harvestapp.com/v2/reports/time/projects?per_page=100&from=20261101&to=20261124&page=2";
  for (const amounts of [
    {},
    { currency: null, billable_amount: null },
    { currency: "USD", billable_amount: 0 },
    { currency: "EUR", billable_amount: 120 },
    { currency: "USD" },
    { billable_amount: 0 },
  ]) {
    const result = op("harvest.reports.projects").output.parse(
      await invoke(
        "harvest.reports.projects",
        input,
        page("results", [{ ...row, ...amounts }], next),
      ),
    ) as { items: unknown[]; nextCursor: string; pagination: unknown };
    assert.deepEqual(result.items, [{ ...row, ...amounts }]);
    assert.equal(result.nextCursor, next);
    assert.deepEqual(result.pagination, { page: 1, perPage: 100, totalPages: 1, totalEntries: 1 });
    assert.ok(z.json().safeParse(result).success);
  }
  for (const amounts of [{ currency: 42 }, { billable_amount: "120" }]) {
    await assert.rejects(
      invoke("harvest.reports.projects", input, page("results", [{ ...row, ...amounts }])),
      {
        code: "provider-invalid-response",
      },
    );
  }
});
