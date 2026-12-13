import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { z } from "zod";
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
  const result = await op.run({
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
  return z.json().parse(op.output.parse(result));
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
    pagination: {},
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

test("Okta service token request signs a short-lived org assertion with no secret or refresh grant", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const definition = {
    ...template.definition,
    id: "okta",
  } as unknown as import("../src/connections/types.ts").ConnectionDefinition;
  const { tokenRequest, readTokens } = await import("../src/connections/protocol.ts");
  const now = new Date("2026-11-24T00:00:00Z");
  const outbound = {
    async request(url: URL, request: any) {
      assert.equal(String(url), "https://example.okta.com/oauth2/v1/token");
      const form = new URLSearchParams(String(request.body));
      assert.equal(form.get("grant_type"), "client_credentials");
      assert.equal(form.get("client_secret"), null);
      assert.equal(
        form.get("client_assertion_type"),
        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      );
      const parts = form.get("client_assertion")!.split(".");
      const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString());
      assert.equal(claims.iss, "YOUR_CLIENT_ID");
      assert.equal(claims.sub, "YOUR_CLIENT_ID");
      assert.equal(claims.aud, String(url));
      assert.equal(claims.exp - claims.iat, 300);
      assert.ok(
        verify(
          "RSA-SHA256",
          Buffer.from(parts[0] + "." + parts[1]),
          publicKey,
          Buffer.from(parts[2]!, "base64url"),
        ),
      );
      return {
        status: 200,
        headers: [],
        body: Readable.from([JSON.stringify({ access_token: "synthetic", expires_in: 3600 })]),
      };
    },
  } as unknown as import("../src/platform/outbound.ts").Outbound;
  const result = await tokenRequest(
    outbound,
    definition,
    { signingPrivateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() },
    { grant_type: "client_credentials", scope: definition.scopes.join(" ") },
    false,
    now,
    AbortSignal.timeout(1000),
  );
  assert.ok(definition.authentication.method === "client_credentials");
  const reading = readTokens(definition.authentication.response, result, now);
  assert.equal(reading.kind, "ok");
});

test("all Okta reads return JSON on their final or empty page", async () => {
  for (const operation of oktaProvider.operations) {
    const name = operation.name.slice("okta.".length);
    assert.deepEqual(await run(name, operation.example, []), { items: [], pagination: {} });
  }
  assert.deepEqual(await run("users.groups", { userId: "00u1" }, [{ id: "00g1" }]), {
    items: [{ id: "00g1" }],
    pagination: {},
  });
});

test("Okta user memberships expose continuation without changing the default request size", async () => {
  const link =
    '<https://example.okta.com/api/v1/users/00u1/groups?after=next&limit=200>; rel="next"';
  const first = await run(
    "users.groups",
    { userId: "00u1" },
    [{ id: "00g1" }],
    [["Link", link]],
    200,
    (request) => assert.equal(request.path, "/users/00u1/groups"),
  );
  assert.deepEqual(first, { items: [{ id: "00g1" }], pagination: { nextAfter: "next" } });
  assert.deepEqual(
    await run(
      "users.groups",
      { userId: "00u1", after: "next" },
      [{ id: "00g2" }],
      [],
      200,
      (request) => assert.equal(request.path, "/users/00u1/groups?after=next"),
    ),
    { items: [{ id: "00g2" }], pagination: {} },
  );
  await run(
    "users.groups",
    { userId: "00u1", limit: 25 },
    [],
    [["Link", link.replace("200", "25")]],
    200,
    (request) => assert.equal(request.path, "/users/00u1/groups?limit=25"),
  );
  for (const bad of [
    link.replace("200", "100"),
    link.replace("00u1", "00u2"),
    link.replace("example.okta.com", "other.okta.com"),
  ]) {
    await assert.rejects(run("users.groups", { userId: "00u1" }, [], [["Link", bad]]), {
      code: "okta-invalid-response",
    });
  }
  await assert.rejects(
    run("users.groups", { userId: "00u1", after: "next" }, [], [["Link", link]]),
    { code: "okta-invalid-response" },
  );
});

test("Okta bounded log continuations use after without since and preserve report parameters", async () => {
  const input = { since: "2026-11-01T00:00:00Z", until: "2026-11-02T00:00:00Z", limit: 17 };
  for (const name of ["system-log.list", "sign-ins.list"]) {
    let firstQuery: URLSearchParams | undefined;
    const first = (await run(
      name,
      input,
      [],
      [["Link", '<https://example.okta.com/api/v1/logs?after=opaque%2B%2F%3D>; rel="next"']],
      200,
      (r) => {
        firstQuery = new URL(r.path, orgOrigin).searchParams;
        assert.equal(firstQuery.get("since"), input.since);
        assert.equal(firstQuery.get("after"), null);
      },
    )) as { pagination: { nextAfter: string } };
    assert.equal(first.pagination.nextAfter, "opaque+/=");
    const continued = { ...input, after: first.pagination.nextAfter };
    assert.deepEqual(
      await run(name, continued, [], [], 200, (r) => {
        const q = new URL(r.path, orgOrigin).searchParams;
        assert.equal(q.get("since"), null);
        assert.equal(q.get("after"), "opaque+/=");
        for (const key of ["until", "limit", "sortOrder", "filter"]) {
          assert.equal(q.get(key), firstQuery!.get(key));
        }
      }),
      { items: [], pagination: {} },
    );
    for (const query of [
      "after=opaque%2B%2F%3D",
      "after=other&limit=99",
      "after=other&until=2026-11-03T00%3A00%3A00Z",
      "after=other&sortOrder=DESCENDING",
      "after=other&filter=changed",
      "after=other&after=duplicate",
    ]) {
      await assert.rejects(
        run(
          name,
          continued,
          [],
          [["Link", `<https://example.okta.com/api/v1/logs?${query}>; rel="next"`]],
        ),
        { code: "okta-invalid-response" },
      );
    }
  }
});
