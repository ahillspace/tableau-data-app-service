import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/okta.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { oktaProvider } from "../src/extensions/okta/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const orgOrigin = "https://example.okta.com";
async function run(
  name: string,
  input: unknown,
  body: unknown,
  headers: [string, string][] = [],
  status = 200,
  inspect?: (r: ProviderRequest) => void,
) {
  const op = oktaProvider.operations.find((o) => o.name === `okta.${name}`)!;
  return op.run({
    input: op.input.parse(input),
    options: op.options.parse({ orgOrigin }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        inspect?.(r);
        return { status, headers, body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
}
test("Okta template and operation schemas are discoverable", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [oktaProvider] });
  for (const op of oktaProvider.operations) op.input.parse(op.example);
});
test("directory projection drops credentials and arbitrary profile fields, preserves next cursor", async () => {
  const result = await run(
    "users.list",
    { status: "ACTIVE" },
    [
      {
        id: "00u1",
        status: "ACTIVE",
        credentials: { password: "secret" },
        profile: { firstName: "A", email: "private@example.com" },
      },
    ],
    [
      [
        "link",
        '<https://example.okta.com/api/v1/users?after=cursor&limit=100&filter=status+eq+%22ACTIVE%22>; rel="next"',
      ],
    ],
    200,
    (r) => {
      assert.equal(r.host, `${orgOrigin}/api/v1`);
      assert.equal(r.method, "GET");
      assert.equal(new URL(r.path, orgOrigin).searchParams.get("filter"), 'status eq "ACTIVE"');
    },
  );
  assert.deepEqual(result, {
    items: [{ id: "00u1", status: "ACTIVE", profile: { firstName: "A" } }],
    pagination: { nextAfter: "cursor" },
  });
});
test("bounded sign-ins normalize outcomes without exposing authentication context", async () => {
  const result = await run(
    "sign-ins.list",
    { since: "2026-11-01T00:00:00Z", until: "2026-11-02T00:00:00Z" },
    [
      {
        uuid: "event",
        published: "2026-11-01T01:00:00Z",
        eventType: "user.session.start",
        outcome: { result: "SUCCESS", reason: "secret" },
        authenticationContext: { externalSessionId: "secret" },
        actor: { id: "00u1", alternateId: "email" },
      },
    ],
    [],
    200,
    (r) => {
      const q = new URL(r.path, orgOrigin).searchParams;
      assert.ok(q.get("filter")?.includes("user.session.start"));
      assert.equal(q.get("until"), "2026-11-02T00:00:00Z");
    },
  );
  assert.deepEqual(result, {
    items: [
      {
        uuid: "event",
        published: "2026-11-01T01:00:00Z",
        eventType: "user.session.start",
        outcome: { result: "SUCCESS" },
        actor: { id: "00u1" },
        normalizedOutcome: "success",
      },
    ],
    pagination: { nextAfter: undefined },
  });
});
test("empty log pages retain continuation; foreign and changed-query links fail", async () => {
  const input = { since: "2026-11-01T00:00:00Z", until: "2026-11-02T00:00:00Z" };
  assert.deepEqual(
    await run(
      "system-log.list",
      input,
      [],
      [["Link", '<https://example.okta.com/api/v1/logs?after=next>; rel="next"']],
    ),
    { items: [], pagination: { nextAfter: "next" } },
  );
  for (const link of [
    "https://evil.okta.com/api/v1/users?after=x",
    "https://example.okta.com/api/v1/users?after=x&limit=99",
  ])
    await assert.rejects(run("users.list", {}, [], [["link", `<${link}>; rel="next"`]]), {
      code: "okta-invalid-response",
    });
});
test("rate limits surface safe waits without replay, malformed data and caller overrides fail", async () => {
  await assert.rejects(run("users.list", {}, "ignored", [["Retry-After", "61"]], 429), (e) => {
    assert.equal((e as any).code, "okta-rate-limited");
    assert.equal((e as any).retryAfterSeconds, 61);
    return true;
  });
  await assert.rejects(run("users.list", {}, {}), { code: "okta-invalid-response" });
  const op = oktaProvider.operations[0]!;
  assert.equal(
    op.options.safeParse({ orgOrigin: "https://example.okta.com.evil.test" }).success,
    false,
  );
  assert.equal(
    op.input.safeParse({ since: "2026-11-02T00:00:00Z", until: "2026-11-01T00:00:00Z" }).success,
    false,
  );
});
