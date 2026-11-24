import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { recurlyAccept, recurlyProvider } from "../src/extensions/recurly/operations.ts";

const q = new URLSearchParams({
  limit: "20",
  order: "asc",
  sort: "updated_at",
  begin_time: "2026-11-01T00:00:00Z",
  end_time: "2026-11-02T00:00:00Z",
  cursor: "opaque+/==",
});
async function call(n: number, body: unknown, status = 200, nextPage?: string) {
  const op = recurlyProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse({ ...(op.example as object), ...(nextPage ? { nextPage } : {}) }),
    options: op.options.parse({ region: "eu" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  op.output.parse(output);
  return { output, request };
}
test("Recurly regional templates use raw sealed key with Basic empty-password wire", () => {
  new Extensions({ providerPackages: [recurlyProvider] });
  for (const n of ["recurly", "recurly-eu"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${n}.json`, import.meta.url), "utf8"),
    );
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    const r = { target: "/subscriptions", headers: [] as [string, string][] };
    placeCredential(r, t.definition.credentialPlacement, {
      input: { kind: "token", value: "fixture-key" },
    });
    assert.deepEqual(r.headers, [
      ["authorization", `Basic ${Buffer.from("fixture-key:").toString("base64")}`],
    ]);
  }
});
test("Recurly versioned read paths and same-origin/resource/query continuation retain decimal native money", async () => {
  for (let n = 0; n < 2; n++) {
    const entity = n ? "invoices" : "subscriptions";
    const next = `https://v3.eu.recurly.com/${entity}?${q}`;
    const row = {
      id: "id",
      state: "active",
      currency: "USD",
      total: 12.34,
      account: { id: "account", email: "omit" },
      billing_info: { first_name: "omit" },
    };
    const { output, request } = await call(n, {
      object: "list",
      has_more: true,
      next,
      data: [row],
    });
    assert.equal(request?.method, "GET");
    assert.equal(request?.host, "https://v3.eu.recurly.com");
    assert.ok(request?.headers?.some(([k, v]) => k === "accept" && v === recurlyAccept));
    assert.ok(!JSON.stringify(output).includes("omit"));
    const cursor = (output as { nextPage: string }).nextPage;
    const follow = await call(n, { object: "list", has_more: false, data: [] }, 200, cursor);
    assert.equal(
      new URL(follow.request!.path, follow.request!.host).searchParams.get("cursor"),
      "opaque+/==",
    );
    assert.equal((follow.output as { nextPage: null }).nextPage, null);
  }
});
test("Recurly rejects hostile/mutated continuation, malformed and HTTP errors", async () => {
  for (const next of [
    `https://evil.test/subscriptions?${q}`,
    `https://v3.eu.recurly.com/invoices?${q}`,
    `https://v3.eu.recurly.com/subscriptions?${q}&extra=x`,
    `https://v3.eu.recurly.com/subscriptions?cursor=x&limit=400`,
  ])
    await assert.rejects(call(0, { object: "list", has_more: true, next, data: [] }), {
      code: "provider-invalid-response",
    });
  await assert.rejects(call(0, {}), { code: "provider-invalid-response" });
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});

test("Recurly retains the original report bounds for a cursor-only provider link and rejects repeated continuations", async () => {
  const first = await call(0, {
    object: "list",
    data: [],
    has_more: true,
    next: "/subscriptions?cursor=next",
  });
  const path = (first.output as { nextPage: string }).nextPage;
  const query = new URL(path, "https://v3.eu.recurly.com").searchParams;
  for (const key of ["begin_time", "end_time", "order", "sort", "limit"])
    assert.equal(query.get(key), q.get(key));
  assert.equal(query.get("cursor"), "next");
  await assert.rejects(
    call(
      0,
      { object: "list", data: [], has_more: true, next: "/subscriptions?cursor=next" },
      200,
      path,
    ),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call(0, {}, 200, "/invoices?cursor=next"), {
    code: "invalid-request",
    upstream: "not-sent",
  });
});
