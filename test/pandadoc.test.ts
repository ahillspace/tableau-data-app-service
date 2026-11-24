import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { pandadocProvider } from "../src/extensions/pandadoc/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const documentId = "BhVzRcxH9Z2LgfPPGXFUBa";
const document = {
  id: documentId,
  name: "Workflow",
  status: "document.completed",
  date_completed: "2026-11-24T00:00:00Z",
};
const op = (name: string) => {
  const o = pandadocProvider.operations.find((v) => v.name === name);
  assert.ok(o);
  return o;
};
const response = (v: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(v)]),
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
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return response(v, status);
      },
    },
  });
}
test("PandaDoc uses registered OAuth read scope rather than legacy API-key or send/download scope", () => {
  new Extensions({ providerPackages: [pandadocProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/pandadoc.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.deepEqual(t.definition.scopes, ["read"]);
  assert.equal(
    t.definition.authentication.authorizationEndpoint,
    "https://app.pandadoc.com/oauth2/authorize",
  );
  assert.equal(
    t.definition.authentication.tokenEndpoint,
    "https://api.pandadoc.com/oauth2/access_token",
  );
  assert.equal(t.definition.authentication.tokenParameters.scope, "read");
  assert.equal(t.definition.credentialPlacement.kind, "bearer");
});
test("PandaDoc four reporting paths preserve status and v2 timeline while dropping signer/content data", async () => {
  const calls: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => calls.push(r);
  await invoke(
    "pandadoc.documents.list",
    { createdFrom: "2026-11-01T00:00:00Z", createdTo: "2026-11-24T00:00:00Z" },
    { results: [document] },
    capture,
  );
  const status = await invoke(
    "pandadoc.documents.status",
    { documentId },
    { ...document, status: "document.error" },
    capture,
  );
  assert.equal((status as { status: string }).status, "document.error");
  const details = await invoke(
    "pandadoc.documents.details",
    { documentId },
    {
      ...document,
      recipients: [{ email: "private" }],
      tokens: [{ value: "private" }],
      fields: { private: "private" },
      metadata: { private: "private" },
      content_date_modified: "2026-11-24T00:00:00Z",
    },
    capture,
  );
  assert.ok(!JSON.stringify(details).includes("private"));
  const audit = await invoke(
    "pandadoc.documents.audit",
    { documentId, offset: 50 },
    {
      count: 51,
      results: [
        {
          id: "event-1",
          action: 7,
          date_created: "2026-11-24T00:00:00Z",
          user: { email: "private" },
          ip_address: "private",
          reason: "private",
        },
      ],
    },
    capture,
  );
  assert.ok(!JSON.stringify(audit).includes("private"));
  assert.equal(calls.length, 4);
  assert.ok(calls.every((r) => r.host === "https://api.pandadoc.com" && r.method === "GET"));
  assert.equal(calls[3]!.path, `/public/v2/documents/${documentId}/audit-trail?limit=50&offset=50`);
});
test("PandaDoc form OAuth exchange/refresh include read scope and map expiry without unsupported auth", async () => {
  const definition = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/pandadoc.json", import.meta.url), "utf8"),
  ).definition as ConnectionDefinition;
  let calls = 0;
  const now = new Date("2026-11-24T00:00:00Z");
  const outbound = {
    async request(url: URL, r: { body: string; headers: [string, string][] }) {
      calls++;
      assert.equal(String(url), "https://api.pandadoc.com/oauth2/access_token");
      const p = new URLSearchParams(r.body);
      assert.equal(p.get("client_id"), "YOUR_PANDADOC_CLIENT_ID");
      assert.equal(p.get("client_secret"), "fixture-secret");
      assert.equal(p.get("scope"), "read");
      assert.ok(
        r.headers.some(
          ([k, v]) => k === "content-type" && v.startsWith("application/x-www-form-urlencoded"),
        ),
      );
      return response({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        expires_in: 3600,
      });
    },
  } as unknown as Outbound;
  for (const parameters of [
    {
      grant_type: "authorization_code",
      code: "fixture",
      redirect_uri: "https://service.test/callback",
    },
    { grant_type: "refresh_token", refresh_token: "fixture-refresh" },
  ]) {
    const r = await tokenRequest(
      outbound,
      definition,
      { clientSecret: "fixture-secret" },
      parameters,
      parameters.grant_type === "refresh_token",
      now,
      AbortSignal.timeout(1000),
    );
    assert.ok(definition.authentication.method === "authorization_code");
    assert.equal(readTokens(definition.authentication.response, r, now).kind, "ok");
  }
  assert.equal(calls, 2);
});
test("PandaDoc date/identity/malformed boundaries and HTTP429 never trigger sends or retries", async () => {
  assert.equal(
    op("pandadoc.documents.list").input.safeParse({
      createdFrom: "2026-01-01T00:00:00Z",
      createdTo: "2026-11-24T00:00:00Z",
    }).success,
    false,
  );
  await assert.rejects(
    invoke("pandadoc.documents.status", { documentId }, { ...document, id: "other" }),
    { code: "provider-invalid-response" },
  );
  let calls = 0;
  await assert.rejects(
    invoke("pandadoc.documents.status", { documentId }, {}, () => calls++, 429),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
