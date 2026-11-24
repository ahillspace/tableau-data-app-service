import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { docusignProvider } from "../src/extensions/docusign/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const accountId = "12345678-1234-4234-8234-123456789abc",
  envelopeId = "22345678-1234-4234-8234-123456789abc";
const options = { apiOrigin: "https://demo.docusign.net", accountId };
const op = (name: string) => {
  const o = docusignProvider.operations.find((v) => v.name === name);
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
    options: o.options.parse(name === "docusign.accounts.list" ? { environment: "demo" } : options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return response(v, status);
      },
    },
  });
}
test("DocuSign environments and least eSignature OAuth scope keep auth and exact account API base separate", () => {
  new Extensions({ providerPackages: [docusignProvider] });
  for (const mode of ["demo", "production"]) {
    const t = JSON.parse(
      readFileSync(
        new URL(`../src/catalog/templates/docusign-${mode}.json`, import.meta.url),
        "utf8",
      ),
    );
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    assert.deepEqual(t.definition.scopes, ["signature"]);
    assert.equal(
      new URL(t.definition.authentication.tokenEndpoint).hostname,
      mode === "demo" ? "account-d.docusign.com" : "account.docusign.com",
    );
    assert.equal(t.definition.authentication.clientAuthentication.method, "client_secret_basic");
  }
  assert.equal(
    op("docusign.envelopes.get").options.safeParse({
      ...options,
      apiOrigin: "https://demo.docusign.net.evil.example",
    }).success,
    false,
  );
});
test("DocuSign four wire reads keep userinfo URLs inert and strip signer/IP/document fields", async () => {
  const calls: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => calls.push(r);
  const accounts = await invoke(
    "docusign.accounts.list",
    {},
    {
      accounts: [
        { account_id: accountId, is_default: true, base_uri: "https://not-auto-followed.invalid" },
      ],
      email: "private",
    },
    capture,
  );
  assert.ok(!JSON.stringify(accounts).includes("private"));
  const env = {
    envelopeId,
    status: "completed",
    completedDateTime: "2026-11-24T00:00:00Z",
    recipients: { email: "private" },
    documentsUri: "private",
  };
  const page = await invoke(
    "docusign.envelopes.list",
    { from: "2026-11-01T00:00:00Z", to: "2026-11-24T00:00:00Z" },
    {
      envelopes: [env],
      startPosition: "0",
      endPosition: "0",
      totalSetSize: "2",
      nextUri: "https://not-followed.invalid",
    },
    capture,
  );
  assert.equal((page as { nextStartPosition: number }).nextStartPosition, 1);
  const detail = await invoke("docusign.envelopes.get", { envelopeId }, env, capture);
  assert.ok(!JSON.stringify(detail).includes("private"));
  const audit = await invoke(
    "docusign.envelopes.audit",
    { envelopeId },
    {
      auditEvents: [
        {
          eventFields: [
            { name: "Action", value: "Completed" },
            { name: "logTime", value: "2026-11-24T00:00:00Z" },
            { name: "UserName", value: "private" },
            { name: "ClientIPAddress", value: "private" },
          ],
        },
      ],
    },
    capture,
  );
  assert.ok(!JSON.stringify(audit).includes("private"));
  assert.equal(calls.length, 4);
  assert.equal(calls[0]!.host, "https://account-d.docusign.com");
  assert.ok(
    calls
      .slice(1)
      .every(
        (r) =>
          r.host === `https://demo.docusign.net/restapi/v2.1/accounts/${accountId}` &&
          r.method === "GET",
      ),
  );
  assert.equal(calls[3]!.path, `/envelopes/${envelopeId}/audit_events`);
});
test("DocuSign confidential token request uses Basic client auth and maps bounded expiry/refresh", async () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/docusign-demo.json", import.meta.url), "utf8"),
  );
  const definition = t.definition as ConnectionDefinition;
  let calls = 0;
  const now = new Date("2026-11-24T00:00:00Z");
  const outbound = {
    async request(url: URL, r: { body: string; headers: [string, string][] }) {
      calls++;
      assert.equal(String(url), "https://account-d.docusign.com/oauth/token");
      assert.ok(
        r.headers.some(
          ([k, v]) =>
            k === "authorization" &&
            v === `Basic ${Buffer.from("YOUR_INTEGRATION_KEY:fixture-secret").toString("base64")}`,
        ),
      );
      const p = new URLSearchParams(r.body);
      assert.equal(p.get("client_secret"), null);
      return response({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        expires_in: 3600,
      });
    },
  } as unknown as Outbound;
  const r = await tokenRequest(
    outbound,
    definition,
    { clientSecret: "fixture-secret" },
    {
      grant_type: "authorization_code",
      code: "fixture",
      redirect_uri: "https://service.test/callback",
    },
    false,
    now,
    AbortSignal.timeout(1000),
  );
  assert.ok(definition.authentication.method === "authorization_code");
  const tokens = readTokens(definition.authentication.response, r, now);
  assert.equal(tokens.kind, "ok");
  assert.equal(calls, 1);
});
test("DocuSign bounds, mismatched envelopes and HTTP429 never authorize sending or retries", async () => {
  assert.equal(
    op("docusign.envelopes.list").input.safeParse({
      from: "2026-01-01T00:00:00Z",
      to: "2026-11-24T00:00:00Z",
    }).success,
    false,
  );
  await assert.rejects(
    invoke("docusign.envelopes.get", { envelopeId }, { envelopeId: accountId, status: "sent" }),
    { code: "provider-invalid-response" },
  );
  let calls = 0;
  await assert.rejects(
    invoke("docusign.envelopes.get", { envelopeId }, {}, () => calls++, 429),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
