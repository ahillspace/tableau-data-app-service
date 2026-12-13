import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { templates } from "../src/catalog/index.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { IntakeProvider, intakeHarness } from "./support/intake-providers.ts";

const base = "https://graph.facebook.com/v27.0",
  name = "meta-proof";
const token = "synthetic-viewer-access",
  secretA = "synthetic-first-app-secret",
  secretB = "synthetic-rotated-app-secret";
const proof = (s: string, t: string) => createHmac("sha256", s).update(t, "utf8").digest("hex");

test("Meta derives app secret proof from separately sealed current secrets on each replica and confines it to the versioned Graph destination", async (t) => {
  // Verify the production-selected HTTPS origin before redirecting the test transport to an independent TLS oracle.
  class Graph extends IntakeProvider {
    override outbound() {
      const transport = super.outbound(),
        request = transport.request.bind(transport);
      transport.request = (url: URL, init: OutboundRequest) => {
        assert.equal(url.origin, new URL(base).origin);
        assert.ok(
          init.headers.some(([key, value]) => key.toLowerCase() === "host" && value === url.host),
        );
        return request(new URL(this.origin), {
          ...init,
          headers: init.headers.filter(([key]) => key.toLowerCase() !== "host"),
          privateHosts: true,
        });
      };
      return transport;
    }
  }
  const p = await new Graph().start();
  t.after(() => p.close());
  const h = await intakeHarness(p);
  t.after(() => h.close());
  const other = await h.replica();
  const template = templates.find((t) => t.id === "meta-marketing-proof")!.definition;
  const d = await h.create(
    h.definition(name, { ...template, ownership: "personal", audience: [h.siteId] }),
  );
  assert.deepEqual(d.setup.missing, ["secrets.clientSecret"]);
  const missingOwner = await h.request(`/v1/native/${name}/me/adaccounts`, {
    bearer: h.app.bearer,
  });
  assert.equal(missingOwner.status, 403);
  assert.equal((await missingOwner.json()).error.code, "not-connected");

  const setToken = (value: string) =>
    h.request(`/v1/definitions/${name}/credential`, {
      method: "PUT",
      bearer: h.app.bearer,
      json: { credential: { kind: "token", value } },
    });
  assert.equal((await setToken(token)).status, 200);
  const missingSecret = await h.native(name, "/me/adaccounts");
  assert.equal(missingSecret.status, 409);
  assert.equal((await missingSecret.json()).error.code, "credential-unavailable");
  assert.equal(p.requests.length, 0);
  const setSecret = async (secret: string | null) => {
    const v = await h.view(name);
    const res = await other.request(`/v1/admin/definitions/${name}/secrets`, {
      method: "PUT",
      json: { expectedVersion: v.version, secrets: { clientSecret: secret } },
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res.text();
  };
  const capture = (s: string, tkn: string) =>
    p.expect("/v27.0/me/adaccounts", (r) => {
      assert.equal(r.headers.authorization, "Bearer " + tkn);
      assert.deepEqual(r.url.searchParams.getAll("appsecret_proof"), [proof(s, tkn)]);
      assert.equal(r.url.searchParams.has("access_token"), false);
      assert.equal(r.url.searchParams.has("appsecret_time"), false);
      assert.deepEqual(r.url.searchParams.getAll("fields"), ["id", "name"]);
      assert.ok(!r.url.href.includes(s));
    });
  const request = () =>
    other.request(
      `/v1/native/${name}/me/adaccounts?fields=id&%61ppsecret_proof=wrong&appsecret_proof=duplicate&access_token=wrong&appsecret_time=5&fields=name`,
      { bearer: h.app.bearer, headers: { authorization: "Bearer replaced" } },
    );
  const viewA = await setSecret(secretA);
  capture(secretA, token);
  assert.equal((await request()).status, 200);
  const viewB = await setSecret(secretB);
  capture(secretB, token);
  assert.equal((await request()).status, 200);
  const rotated = "synthetic-viewer-next";
  assert.equal((await setToken(rotated)).status, 200);
  capture(secretB, rotated);
  assert.equal((await request()).status, 200);
  await setSecret(null);
  const count = p.requests.length;
  const clearedSecret = await request();
  assert.equal(clearedSecret.status, 409);
  const body = await clearedSecret.json();
  assert.equal(body.error.code, "credential-unavailable");
  assert.equal(body.error.upstream, "not-sent");
  assert.equal(p.requests.length, count);
  await setSecret(secretB);
  capture(secretB, rotated);
  assert.equal((await request()).status, 200);
  p.assertComplete();
  for (const patch of [
    { apiHosts: ["https://example.invalid/v27.0"] },
    { apiHosts: [base + "/unversioned"] },
    { apiHosts: [base, "https://graph.facebook.com/v26.0"] },
    { authentication: { method: "none" } as const },
  ]) {
    const res = await h.request("/v1/admin/definitions", {
      method: "POST",
      json: h.definition("invalid", { ...template, ...patch }),
    });
    assert.equal(res.status, 400);
  }
  await h.assertSafe(
    [secretA, secretB, token, rotated, proof(secretA, token), proof(secretB, rotated)],
    [viewA, viewB],
  );
});
