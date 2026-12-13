import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { templates } from "../src/catalog/index.ts";
import { readTokens, type TokenExchange, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import type { Authentication } from "../src/contracts/operator.ts";
import { ServiceError } from "../src/platform/errors.ts";
import {
  deferred,
  intakeProviderFixture as fixture,
  type IntakeHarness,
  IntakeProvider,
  signingKey,
  tokenResponse,
} from "./support/intake-providers.ts";

function authorization(
  provider: IntakeProvider,
): Extract<Authentication, { method: "authorization_code" }> {
  return {
    method: "authorization_code",
    authorizationEndpoint: `${provider.origin}/authorize`,
    tokenEndpoint: `${provider.origin}/token`,
    clientAuthentication: { method: "none", clientId: "fixture-client" },
    pkce: "S256",
    scopeParameter: { name: "scope", separator: " " },
    response: tokenResponse,
  };
}

async function beginOAuth(h: IntakeHarness, id: string) {
  const started = await h.request(`/v1/admin/definitions/${id}/connect`, {
    method: "POST",
    json: {},
  });
  assert.equal(started.status, 201);
  const begun = await started.json();
  const redirect = await h.request(new URL(begun.url).pathname, { headers: { cookie: h.cookie } });
  assert.equal(redirect.status, 302);
  const url = new URL(redirect.headers.get("location") as string);
  const query = new URLSearchParams({
    state: url.searchParams.get("state") as string,
    code: "fixture-code",
  });
  return {
    transactionId: begun.transactionId as string,
    finish: () => h.request(`/v1/oauth/callback?${query}`, { headers: { cookie: h.cookie } }),
  };
}

for (const outcome of ["drop", "interrupted", "timeout", "malformed", "refused"] as const) {
  test(`OAuth callback records and reports ${outcome} token exchange outcome without replay`, async (t) => {
    const { provider, h } = await fixture(t);
    await h.create(h.definition("oauth", { authentication: authorization(provider) }));
    const flow = await beginOAuth(h, "oauth");
    const release = deferred();
    const expected = outcome === "refused" ? "exchange-failed" : "exchange-uncertain";
    provider.expect(
      "/token",
      (request) => {
        assert.equal(request.form.get("grant_type"), "authorization_code");
      },
      outcome === "drop"
        ? { drop: true }
        : outcome === "interrupted"
          ? { interruptBody: true }
          : outcome === "timeout"
            ? { wait: release.promise }
            : outcome === "refused"
              ? { status: 400, json: { error: "invalid_grant" } }
              : { body: "incomplete-json" },
    );
    const response = await flow.finish();
    release.resolve();
    assert.equal(response.status, 502);
    const page = await response.text();
    assert.match(page, new RegExp(`"status":"failed","code":"${expected}"`));
    const saved = await h.db
      .selectFrom("connect_transactions")
      .selectAll()
      .where("id", "=", flow.transactionId)
      .executeTakeFirstOrThrow();
    assert.equal(saved.status, "failed");
    assert.equal(saved.failure, expected);
    assert.equal(saved.pkce_verifier, null);
    assert.equal(saved.state_hash, null);
    assert.equal((await h.connections.listConnections({ definitionId: "oauth" })).length, 0);
    assert.equal((await flow.finish()).status, 400);
    assert.equal(provider.count("/token"), 1);
    provider.assertComplete();
  });
}

for (const [initial, refresh] of [
  ["form", "json"],
  ["json", "form"],
  ["form", undefined],
] as const) {
  test(`OAuth negotiates ${initial} initial and ${refresh ?? "inherited form"} refresh responses`, async (t) => {
    const { provider, h } = await fixture(t);
    const auth = authorization(provider);
    auth.response = {
      ...tokenResponse,
      format: initial,
      mapping: {
        ...tokenResponse.mapping,
        refreshToken: ["refresh_token"],
      },
    };
    if (refresh) auth.refreshResponse = { ...auth.response, format: refresh };
    await h.create(h.definition("oauth", { authentication: auth }));
    const flow = await beginOAuth(h, "oauth");
    function expectToken(grant: string, accessToken: string, expiresIn: number) {
      const reply: { json?: unknown; body?: string } = {};
      provider.expect(
        "/token",
        (request) => {
          assert.equal(request.form.get("grant_type"), grant);
          const values = {
            access_token: accessToken,
            refresh_token: "fixture-refresh",
            expires_in: String(expiresIn),
          };
          if (request.headers.accept === "application/x-www-form-urlencoded")
            reply.body = new URLSearchParams(values).toString();
          else reply.json = values;
        },
        reply,
      );
    }
    expectToken("authorization_code", "fixture-initial-token", 120);
    const connected = await flow.finish();
    assert.equal(connected.status, 200, await connected.clone().text());
    provider.expect("/native", (request) =>
      assert.equal(request.headers.authorization, "Bearer fixture-initial-token"),
    );
    assert.equal((await h.native("oauth")).status, 200);
    h.identity.clock.offsetMs += 110_000;
    expectToken("refresh_token", "fixture-renewed-token", 3600);
    provider.expect("/native", (request) =>
      assert.equal(request.headers.authorization, "Bearer fixture-renewed-token"),
    );
    assert.equal((await h.native("oauth")).status, 200);
    assert.deepEqual(
      provider.requests
        .filter((request) => request.url.pathname === "/token")
        .map((request) => request.headers.accept),
      [initial, refresh ?? initial].map((format) =>
        format === "form" ? "application/x-www-form-urlencoded" : "application/json",
      ),
    );
    provider.assertComplete();
  });
}

test("OAuth form preserves mixed raw Unicode, escapes and literal percent signs", async (t) => {
  const { provider, h } = await fixture(t);
  const auth = authorization(provider);
  auth.response = {
    ...tokenResponse,
    format: "form",
    mapping: {
      ...tokenResponse.mapping,
      refreshToken: ["refresh_token"],
      accountId: [["account"]],
      accountName: [["name"]],
    },
  };
  await h.create(h.definition("mixed-form", { authentication: auth }));
  const flow = await beginOAuth(h, "mixed-form");
  const body =
    "access_token=fixture-initial-token&expires_in=120" +
    "&refresh_token=ignored&refresh_token=更新%2B%zz" +
    "&account=利用者&name=ignored&na%6De=€+50%+更新%2B%26%3D";
  provider.expect("/token", () => {}, { body });
  assert.equal((await flow.finish()).status, 200);
  h.identity.clock.offsetMs += 110_000;
  provider.expect(
    "/token",
    (request) => {
      assert.equal(request.form.get("grant_type"), "refresh_token");
      assert.equal(request.form.get("refresh_token"), "更新+%zz");
    },
    { body: body.replace("fixture-initial-token", "fixture-renewed-token") },
  );
  provider.expect("/native", (request) => {
    assert.equal(request.headers.authorization, "Bearer fixture-renewed-token");
  });
  const renewed = await h.native("mixed-form");
  provider.assertComplete();
  assert.equal(renewed.status, 200, await renewed.clone().text());
  const connection = await h.db
    .selectFrom("connections")
    .select(["account", "account_name"])
    .where("definition_id", "=", "mixed-form")
    .executeTakeFirstOrThrow();
  assert.equal(connection.account, "利用者");
  assert.equal(connection.account_name, "€ 50% 更新+&=");
});

for (const encoding of ["json", "form-raw", "form-percent"] as const) {
  for (const corrupted of ["refresh_token", "accepted"] as const) {
    test(`unreadable UTF-8 in ${encoding} ${corrupted} preserves the OAuth grant`, async (t) => {
      const { provider, h } = await fixture(t);
      const format = encoding === "json" ? "json" : "form";
      const auth = authorization(provider);
      auth.response = {
        format,
        rules: {
          successStatuses: [200],
          rejectedGrant: [{ path: ["accepted"], exists: false }],
        },
        mapping: {
          ...tokenResponse.mapping,
          refreshToken: ["refresh_token"],
          accountId: [["account"]],
          accountName: [["name"]],
        },
      };
      await h.create(h.definition("utf8", { authentication: auth }));
      const flow = await beginOAuth(h, "utf8");
      const refreshToken = "fixture-更新+%zz%";
      const values = {
        accepted: "true",
        access_token: "fixture-initial-token",
        refresh_token: refreshToken,
        expires_in: "120",
        account: "利用者",
        name: "更新 + 50% = �",
      };
      const encode = (body: Record<string, string>) =>
        format === "json"
          ? JSON.stringify(body)
          : new URLSearchParams(body).toString() + "&note=%zz&literal=%";
      provider.expect("/token", () => {}, { body: encode(values) });
      assert.equal((await flow.finish()).status, 200);
      const before = await h.db
        .selectFrom("connections")
        .selectAll()
        .where("definition_id", "=", "utf8")
        .executeTakeFirstOrThrow();
      assert.equal(before.account, values.account);
      assert.equal(before.account_name, values.name);
      h.identity.clock.offsetMs += 110_000;
      const damaged = encode({
        ...values,
        access_token: "fixture-renewed-token",
        refresh_token: corrupted === "refresh_token" ? "bad-BYTE-token" : refreshToken,
      }).replace(corrupted === "accepted" ? "accepted" : "BYTE", "INVALID");
      const body =
        encoding === "form-percent"
          ? damaged.replace("INVALID", "%FF")
          : Buffer.concat(
              damaged
                .split("INVALID")
                .map((part, index) =>
                  index === 0
                    ? Buffer.from(part)
                    : Buffer.concat([Buffer.from([0xff]), Buffer.from(part)]),
                ),
            );
      provider.expect(
        "/token",
        (request) => {
          assert.equal(request.form.get("refresh_token"), refreshToken);
        },
        { body },
      );
      const response = await h.native("utf8");
      assert.equal(response.status, 502, await response.clone().text());
      assert.equal((await response.json()).error.code, "refresh-uncertain");
      const after = await h.db
        .selectFrom("connections")
        .selectAll()
        .where("id", "=", before.id)
        .executeTakeFirstOrThrow();
      assert.deepEqual(after, before, "unreadable reply cannot change the saved connection");
      assert.equal(provider.count("/native"), 0);
      assert.equal(provider.count("/token"), 2, "the refresh is not replayed automatically");
      provider.expect(
        "/token",
        (request) => {
          assert.equal(request.form.get("refresh_token"), refreshToken);
        },
        {
          body: encode({ ...values, access_token: "fixture-recovered-token", expires_in: "3600" }),
        },
      );
      provider.expect("/native", (request) => {
        assert.equal(request.headers.authorization, "Bearer fixture-recovered-token");
      });
      assert.equal((await h.native("utf8")).status, 200);
      provider.assertComplete();
    });
  }
}

for (const method of ["client_credentials", "signed_jwt_exchange"] as const) {
  test(`${method} negotiates a configured form token response`, async (t) => {
    const { provider, h } = await fixture(t);
    const key = signingKey();
    const response = {
      ...tokenResponse,
      format: "form" as const,
      mapping: { accessToken: ["access_token"], expiresAt: ["expires_at"] },
    };
    const authentication: Authentication =
      method === "client_credentials"
        ? {
            method,
            tokenEndpoint: `${provider.origin}/token`,
            clientAuthentication: { method: "none" },
            scopeParameter: { name: "scope", separator: " " },
            response,
          }
        : {
            method,
            tokenEndpoint: `${provider.origin}/token`,
            jwt: { algorithm: "RS256", issuer: { credential: "issuer" }, ttlSeconds: 300 },
            response,
          };
    await h.create(
      h.definition("generated", {
        authentication,
        ...(method === "signed_jwt_exchange"
          ? { credential: { kind: "jwt", privateKey: key.privateKey, issuer: "fixture-issuer" } }
          : {}),
      }),
    );
    const reply: { json?: unknown; body?: string } = {};
    provider.expect(
      "/token",
      (request) => {
        const values = {
          access_token: "fixture-form-token",
          expires_at: new Date(h.identity.clock.now().getTime() + 3_600_000).toISOString(),
        };
        if (request.headers.accept === "application/x-www-form-urlencoded")
          reply.body = new URLSearchParams(values).toString();
        else reply.json = values;
      },
      reply,
    );
    provider.expect("/native", (request) =>
      assert.equal(request.headers.authorization, "Bearer fixture-form-token"),
    );
    const native = await h.native("generated");
    assert.equal(native.status, 200, await native.clone().text());
    assert.equal(provider.requests[0]?.headers.accept, "application/x-www-form-urlencoded");
    provider.assertComplete();
  });
}

for (const operation of ["refresh", "exchange"] as const) {
  for (const status of [200, 400, 429, 503]) {
    test(`configured HTTP ${status} rejected grant during ${operation} preserves the correct connection authority`, async (t) => {
      const { provider, h } = await fixture(t);
      const response = {
        ...tokenResponse,
        rules: {
          successStatuses: [200],
          rejectedGrant: [{ path: ["error"], equals: "invalid_grant" }],
        },
        mapping: { ...tokenResponse.mapping, refreshToken: ["refresh_token"] },
      };
      const auth: Authentication =
        operation === "refresh"
          ? { ...authorization(provider), response }
          : {
              method: "client_credentials",
              tokenEndpoint: `${provider.origin}/token`,
              clientAuthentication: { method: "none" },
              scopeParameter: { name: "scope", separator: " " },
              response,
            };
      await h.create(h.definition("grant", { authentication: auth }));
      provider.expect("/token", () => {}, {
        json: {
          access_token: "fixture-old-token",
          refresh_token: "fixture-refresh",
          expires_in: 120,
        },
      });
      if (operation === "refresh") {
        const flow = await beginOAuth(h, "grant");
        assert.equal((await flow.finish()).status, 200);
      }
      provider.expect("/native", () => {});
      assert.equal((await h.native("grant")).status, 200);
      const before = await h.db
        .selectFrom("connections")
        .selectAll()
        .where("definition_id", "=", "grant")
        .executeTakeFirstOrThrow();
      h.identity.clock.offsetMs += 130_000;
      provider.expect("/token", () => {}, { status, json: { error: "invalid_grant" } });
      const rejected = await h.native("grant");
      const definitive = status === 200 || status === 400;
      assert.equal(rejected.status, definitive ? 403 : 502);
      assert.equal(
        (await rejected.json()).error.code,
        definitive ? "needs-authorization" : `${operation}-uncertain`,
      );
      const after = await h.db
        .selectFrom("connections")
        .selectAll()
        .where("id", "=", before.id)
        .executeTakeFirstOrThrow();
      assert.equal(after.status, definitive ? "needs-authorization" : "connected");
      assert.equal(after.disconnect_reason, definitive ? `${operation}-rejected` : null);
      assert.deepEqual(after.sealed, before.sealed);
      assert.deepEqual(after.authorized_at, before.authorized_at);
      assert.equal(after.credential_generation, before.credential_generation);
      const apps = await h.request("/v1/definitions", { bearer: h.app.bearer });
      assert.equal(
        (await apps.json()).definitions.find((row: { id: string }) => row.id === "grant").status,
        after.status,
      );
      if (definitive) {
        assert.equal((await h.native("grant")).status, 403);
        assert.equal(provider.count("/token"), 2);
      } else {
        provider.expect("/token", () => {}, {
          json: { access_token: "fixture-recovered-token", expires_in: 3600 },
        });
        provider.expect("/native", (request) =>
          assert.equal(request.headers.authorization, "Bearer fixture-recovered-token"),
        );
        assert.equal((await h.native("grant")).status, 200);
      }
      provider.assertComplete();
    });
  }
}

test("OAuth callback reports an expressly configured HTTP 200 grant rejection as definitive", async (t) => {
  const { provider, h } = await fixture(t);
  const auth = authorization(provider);
  auth.response = {
    ...tokenResponse,
    rules: {
      successStatuses: [200],
      rejectedGrant: [{ path: ["error"], equals: "invalid_grant" }],
    },
  };
  await h.create(h.definition("grant", { authentication: auth }));
  const flow = await beginOAuth(h, "grant");
  provider.expect("/token", () => {}, { json: { error: "invalid_grant" } });
  const response = await flow.finish();
  assert.equal(response.status, 502);
  assert.match(await response.text(), /"status":"failed","code":"exchange-failed"/);
  const saved = await h.db
    .selectFrom("connect_transactions")
    .select("failure")
    .where("id", "=", flow.transactionId)
    .executeTakeFirstOrThrow();
  assert.equal(saved.failure, "exchange-failed");
  provider.assertComplete();
});

for (const [variant, predicate] of [
  ["domo", "equals"],
  ["domo", "missing"],
  ["marketo-custom-service", "equals"],
  ["marketo-custom-service", "missing"],
  ["salesforce-marketing-cloud", "equals"],
  ["salesforce-marketing-cloud", "missing"],
  ["data360-core", "equals"],
  ["data360-core", "missing"],
  ["data360-final", "equals"],
  ["data360-final", "missing"],
] as const) {
  test(`${variant} ${predicate} rejection is classified on the original response`, async () => {
    const templateId = variant.startsWith("data360-") ? "salesforce-data360" : variant;
    const template = structuredClone(
      templates.find((entry) => entry.id === templateId)?.definition,
    );
    assert.ok(template?.authentication && "response" in template.authentication);
    const omittedField =
      variant === "domo" || variant === "marketo-custom-service" ? "scope" : "token_type";
    if (predicate === "missing")
      template.authentication.response.rules.rejectedGrant = [
        { path: [omittedField], exists: false },
      ];
    else if (variant !== "domo")
      template.authentication.response.rules.rejectedGrant = [
        { path: ["error"], equals: "invalid_grant" },
      ];
    const parsed = validateDefinition({ ...template, id: "specialized" }, { siteIds: new Set() });
    assert.deepEqual(parsed.errors, []);
    assert.ok(parsed.definition);
    const definition: ConnectionDefinition = {
      ...parsed.definition,
      generation: 1,
      version: 1,
      secretGeneration: 1,
      retired: false,
    };
    const auth = definition.authentication;
    assert.ok("response" in auth && "tokenEndpoint" in auth);
    const initialOrigin = new URL(auth.tokenEndpoint).origin;
    const responseConfig = auth.response;
    const now = new Date("2026-12-01T00:00:00Z");
    const origin = new URL(definition.apiHosts[0]!).origin;
    const core =
      auth.method === "jwt_bearer" ? auth.dataCloudExchange?.salesforceOrigin : undefined;
    const base = {
      access_token: "fixture-specialized-token",
      scope: "fixture-account-scope",
      token_type: "bearer",
      expires_in: 120,
    };
    const coreToken = {
      access_token: "fixture-core-token",
      token_type: "Bearer",
      instance_url: core,
    };
    const finalToken = { ...base, instance_url: origin };
    const valid: Record<string, unknown> =
      variant === "data360-core"
        ? coreToken
        : variant === "data360-final"
          ? finalToken
          : variant === "salesforce-marketing-cloud"
            ? { ...base, rest_instance_url: origin }
            : base;
    const denial = { error: variant === "domo" ? "invalid_client" : "invalid_grant" };
    const deniedToken: Record<string, unknown> = { ...valid, ...denial };
    if (predicate === "missing") delete deniedToken[omittedField];
    const rejectedBodies =
      predicate === "missing" ? [denial, deniedToken, {}] : [denial, deniedToken];
    const parameters: Record<string, string> =
      auth.method === "jwt_bearer"
        ? {
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: "fixture-assertion",
          }
        : { grant_type: "client_credentials" };
    async function exchange(
      body: Record<string, unknown> | string,
      status = 200,
      failure?: ServiceError,
      resume = false,
    ) {
      const replies =
        variant === "data360-final"
          ? [
              { status: 200, body: coreToken },
              { status, body },
            ]
          : [
              { status, body },
              ...(variant === "data360-core" ? [{ status: 200, body: finalToken }] : []),
            ];
      let calls = 0;
      let savedExchange: TokenExchange | undefined;
      const unsent = new ServiceError(403, "admission-denied", "Synthetic admission expiry", {
        upstream: "not-sent",
      });
      const outbound: Parameters<typeof tokenRequest>[0] = {
        async request(url, init) {
          const index = calls++;
          assert.equal(init.signal?.aborted, false);
          const initial = index === 0;
          assert.equal(url.origin, initial ? initialOrigin : core);
          if (failure && (variant !== "data360-final" || !initial)) throw failure;
          if (resume && index === 1) throw unsent;
          const reply = replies[resume && index === 2 ? 1 : index];
          assert.ok(reply, "no extra provider requests");
          return {
            status: reply.status,
            headers: [],
            body: Readable.from([
              typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body),
            ]),
          };
        },
      };
      const operation = tokenRequest(
        outbound,
        definition,
        { clientSecret: "fixture-client-secret" },
        parameters,
        false,
        now,
        AbortSignal.timeout(1000),
        (exchange) => {
          savedExchange = exchange;
        },
      );
      try {
        let response: Awaited<ReturnType<typeof tokenRequest>>;
        if (resume) {
          await assert.rejects(operation, (error) => error === unsent);
          assert.ok(savedExchange);
          response = await savedExchange(outbound);
        } else response = await operation;
        return { reading: readTokens(responseConfig, response, now), calls };
      } finally {
        if (failure) assert.equal(calls, variant === "data360-final" ? 2 : 1);
      }
    }
    const success = await exchange(valid);
    assert.equal(success.reading.kind, "ok");
    assert.equal(success.calls, core ? 2 : 1);
    for (const status of [200, 400, 429, 503]) {
      for (const body of rejectedBodies) {
        const outcome = await exchange(body, status);
        assert.deepEqual(
          outcome.reading,
          {
            kind: "error",
            definitive: status === 200 || status === 400,
            rejectsGrant: status === 200 || status === 400,
          },
          `${status} denial with ${Object.keys(body).join(",")}`,
        );
        assert.equal(outcome.calls, variant === "data360-final" ? 2 : 1);
      }
    }
    if (variant === "data360-final") {
      for (const status of [200, 400, 429, 503]) {
        for (const [body, denied] of [
          [valid, false],
          ...rejectedBodies.map((body) => [body, true] as const),
        ] as const) {
          const resumed = await exchange(body, status, undefined, true);
          assert.equal(resumed.calls, 3, "saved exchange resumes without repeating the core grant");
          if (!denied && status === 200) assert.equal(resumed.reading.kind, "ok");
          else
            assert.deepEqual(resumed.reading, {
              kind: "error",
              definitive: status === 200 || status === 400,
              rejectsGrant: denied && (status === 200 || status === 400),
            });
        }
      }
    }
    for (const unreadable of ["", "not-json", '{"token_type":"Bearer"']) {
      for (const status of [200, 400, 429, 503]) {
        const invalid = await exchange(unreadable, status);
        assert.deepEqual(invalid.reading, {
          kind: "error",
          definitive: status === 400,
          rejectsGrant: false,
        });
        assert.equal(invalid.calls, variant === "data360-final" ? 2 : 1);
        if (variant === "data360-final") {
          const resumed = await exchange(unreadable, status, undefined, true);
          assert.deepEqual(resumed.reading, {
            kind: "error",
            definitive: status === 400,
            rejectsGrant: false,
          });
          assert.equal(resumed.calls, 3, "unreadable saved reply never repeats the core grant");
        }
      }
    }
    const malformed = { ...valid, token_type: "not-a-bearer" };
    assert.deepEqual((await exchange(malformed)).reading, {
      kind: "error",
      definitive: false,
      rejectsGrant: false,
    });
    const incomplete = { ...valid };
    if (variant === "data360-core") incomplete.instance_url = "https://other.my.salesforce.com";
    else delete incomplete.expires_in;
    assert.deepEqual((await exchange(incomplete)).reading, {
      kind: "error",
      definitive: false,
      rejectsGrant: false,
    });
    if (variant === "salesforce-marketing-cloud" || variant === "data360-final") {
      const wrongOrigin = {
        ...valid,
        [variant === "salesforce-marketing-cloud" ? "rest_instance_url" : "instance_url"]:
          "https://other.invalid",
      };
      assert.deepEqual((await exchange(wrongOrigin)).reading, {
        kind: "error",
        definitive: false,
        rejectsGrant: false,
      });
    }
    for (const upstream of ["not-sent", "may-have-been-sent"] as const) {
      const failure = new ServiceError(
        502,
        "fixture-transport-failure",
        "Synthetic transport failure",
        { upstream },
      );
      await assert.rejects(exchange(valid, 200, failure), (error) => error === failure);
    }
  });
}

for (const [format, unreadable] of [
  ["json", ""],
  ["json", "not-json"],
  ["json", '{"scope":"read"'],
  ["form", ""],
] as const) {
  test(`OAuth ${format} refresh keeps authority after unreadable ${JSON.stringify(unreadable)} and rejects a real omission`, async (t) => {
    const { provider, h } = await fixture(t);
    const auth = authorization(provider);
    auth.response = {
      ...tokenResponse,
      rules: { successStatuses: [200], rejectedGrant: [{ path: ["scope"], exists: false }] },
      mapping: { ...tokenResponse.mapping, refreshToken: ["refresh_token"] },
    };
    auth.refreshResponse = { ...auth.response, format };
    await h.create(h.definition("unreadable", { authentication: auth }));
    const flow = await beginOAuth(h, "unreadable");
    const token = {
      access_token: "fixture-initial-token",
      refresh_token: "fixture-refresh",
      expires_in: "120",
      scope: "read",
    };
    provider.expect("/token", () => {}, { json: token });
    assert.equal((await flow.finish()).status, 200);
    const before = await h.db
      .selectFrom("connections")
      .selectAll()
      .where("definition_id", "=", "unreadable")
      .executeTakeFirstOrThrow();
    h.identity.clock.offsetMs += 130_000;
    provider.expect("/token", () => {}, { body: unreadable });
    const failed = await h.native("unreadable");
    assert.equal(failed.status, 502);
    assert.equal((await failed.json()).error.code, "refresh-uncertain");
    const after = await h.db
      .selectFrom("connections")
      .selectAll()
      .where("id", "=", before.id)
      .executeTakeFirstOrThrow();
    assert.deepEqual(
      after,
      before,
      "unreadable responses preserve the stored connection and credential",
    );
    const apps = await h.request("/v1/definitions", { bearer: h.app.bearer });
    assert.equal(
      (await apps.json()).definitions.find((row: { id: string }) => row.id === "unreadable").status,
      "connected",
    );
    const recovered = { ...token, access_token: "fixture-recovered-token" };
    provider.expect(
      "/token",
      () => {},
      format === "json" ? { json: recovered } : { body: new URLSearchParams(recovered).toString() },
    );
    provider.expect("/native", (request) =>
      assert.equal(request.headers.authorization, "Bearer fixture-recovered-token"),
    );
    assert.equal((await h.native("unreadable")).status, 200);
    h.identity.clock.offsetMs += 130_000;
    provider.expect(
      "/token",
      () => {},
      format === "json" ? { json: {} } : { body: "error=invalid_grant" },
    );
    const denied = await h.native("unreadable");
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, "needs-authorization");
    assert.equal(
      (
        await h.db
          .selectFrom("connections")
          .select("status")
          .where("id", "=", before.id)
          .executeTakeFirstOrThrow()
      ).status,
      "needs-authorization",
    );
    provider.assertComplete();
  });
}

for (const variant of [
  "domo",
  "marketo-custom-service",
  "salesforce-marketing-cloud",
  "data360-core",
  "data360-final",
] as const) {
  test(`${variant} applies configured success and failure predicates before token validation`, async () => {
    const template = structuredClone(
      templates.find(
        (entry) => entry.id === (variant.startsWith("data360-") ? "salesforce-data360" : variant),
      )?.definition,
    );
    assert.ok(template?.authentication && "response" in template.authentication);
    template.authentication.response.rules = {
      successStatuses: [200],
      success: [{ path: ["decision"], equals: "accepted" }],
      failure: [{ path: ["error"], equals: "provider_denied" }],
    };
    const parsed = validateDefinition(
      { ...template, id: "predicate-exchange" },
      { siteIds: new Set() },
    );
    assert.deepEqual(parsed.errors, []);
    assert.ok(parsed.definition);
    const definition: ConnectionDefinition = {
      ...parsed.definition,
      generation: 1,
      version: 1,
      secretGeneration: 1,
      retired: false,
    };
    const auth = definition.authentication;
    assert.ok("response" in auth);
    const core =
      auth.method === "jwt_bearer" ? auth.dataCloudExchange?.salesforceOrigin : undefined;
    const coreToken = {
      access_token: "fixture-core-token",
      token_type: "Bearer",
      instance_url: core,
    };
    const token = {
      access_token: "fixture-provider-token",
      token_type: "bearer",
      expires_in: 120,
      instance_url: new URL(definition.apiHosts[0]!).origin,
      rest_instance_url: new URL(definition.apiHosts[0]!).origin,
      decision: "accepted",
    };
    const now = new Date("2026-12-01T00:00:00Z");
    for (const outcome of ["accepted", "refused", "unmatched", "malformed"] as const) {
      const valid = variant === "data360-core" ? coreToken : token;
      const reply =
        outcome === "refused"
          ? { error: "provider_denied" }
          : outcome === "unmatched"
            ? { ...valid, decision: "pending" }
            : outcome === "malformed"
              ? { ...valid, token_type: "invalid" }
              : valid;
      const replies =
        variant === "data360-final"
          ? [coreToken, reply]
          : variant === "data360-core" && (outcome === "accepted" || outcome === "unmatched")
            ? [reply, token]
            : [reply];
      let calls = 0;
      const response = await tokenRequest(
        {
          async request() {
            const body = replies[calls++];
            assert.ok(body, "a refused core grant must not start the final exchange");
            return { status: 200, headers: [], body: Readable.from([JSON.stringify(body)]) };
          },
        },
        definition,
        { clientSecret: "fixture-secret" },
        { assertion: "fixture-assertion" },
        false,
        now,
        AbortSignal.timeout(1000),
      );
      const reading = readTokens(auth.response, response, now);
      if (outcome === "accepted" || (variant === "data360-core" && outcome === "unmatched")) {
        assert.equal(reading.kind, "ok");
        assert.equal(calls, core ? 2 : 1);
      } else {
        assert.deepEqual(
          reading,
          { kind: "error", definitive: outcome === "refused", rejectsGrant: false },
          outcome,
        );
        assert.equal(calls, variant === "data360-final" ? 2 : 1);
      }
    }
  });
}

for (const [format, unreadable] of [
  ["json", ""],
  ["json", "not-json"],
  ["json", '{"scope":"read"'],
  ["json", "null"],
  ["form", ""],
] as const) {
  for (const operation of ["callback", "refresh"] as const) {
    test(`${operation} ${format} absent-field failure rule keeps unreadable ${JSON.stringify(unreadable)} uncertain`, async (t) => {
      const { provider, h } = await fixture(t);
      const auth = authorization(provider);
      auth.response = {
        ...tokenResponse,
        format,
        rules: { successStatuses: [200], failure: [{ path: ["scope"], exists: false }] },
        mapping: { ...tokenResponse.mapping, refreshToken: ["refresh_token"] },
      };
      await h.create(h.definition("absent-field", { authentication: auth }));
      const flow = await beginOAuth(h, "absent-field");
      const token = {
        access_token: "fixture-initial-token",
        refresh_token: "fixture-refresh",
        expires_in: "120",
        scope: "read",
      };
      const reply = (body: typeof token) =>
        format === "json" ? { json: body } : { body: new URLSearchParams(body).toString() };
      if (operation === "refresh") {
        provider.expect("/token", () => {}, reply(token));
        assert.equal((await flow.finish()).status, 200);
        h.identity.clock.offsetMs += 130_000;
      }
      const before = await h.db
        .selectFrom("connections")
        .selectAll()
        .where("definition_id", "=", "absent-field")
        .execute();
      provider.expect("/token", () => {}, { body: unreadable });
      const failed =
        operation === "callback" ? await flow.finish() : await h.native("absent-field");
      assert.equal(failed.status, 502);
      const expected = operation === "callback" ? "exchange-uncertain" : "refresh-uncertain";
      if (operation === "callback") {
        assert.match(await failed.text(), new RegExp(`"status":"failed","code":"${expected}"`));
        const saved = await h.db
          .selectFrom("connect_transactions")
          .selectAll()
          .where("id", "=", flow.transactionId)
          .executeTakeFirstOrThrow();
        assert.equal(saved.failure, expected);
        assert.equal(saved.state_hash, null);
        assert.equal(saved.pkce_verifier, null);
        assert.equal((await flow.finish()).status, 400);
      } else {
        const error = (await failed.json()).error;
        assert.equal(error.code, expected);
        assert.equal(error.upstream, "not-sent");
      }
      assert.deepEqual(
        await h.db
          .selectFrom("connections")
          .selectAll()
          .where("definition_id", "=", "absent-field")
          .execute(),
        before,
        "unreadable replies preserve stored credentials and authority",
      );
      assert.equal(provider.count("/token"), operation === "callback" ? 1 : 2);
      assert.equal(provider.count("/native"), 0);

      const retry = operation === "callback" ? await beginOAuth(h, "absent-field") : undefined;
      provider.expect(
        "/token",
        () => {},
        format === "json" ? { json: {} } : { body: "error=denied" },
      );
      const refused = retry ? await retry.finish() : await h.native("absent-field");
      assert.equal(refused.status, 502);
      if (retry) assert.match(await refused.text(), /"status":"failed","code":"exchange-failed"/);
      else assert.equal((await refused.json()).error.code, "refresh-failed");
      assert.deepEqual(
        await h.db
          .selectFrom("connections")
          .selectAll()
          .where("definition_id", "=", "absent-field")
          .execute(),
        before,
      );
      provider.assertComplete();
    });
  }
}
