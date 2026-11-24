import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import oauth from "../src/catalog/templates/hubspot-oauth.json" with { type: "json" };
import privateApp from "../src/catalog/templates/hubspot-private.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens } from "../src/connections/protocol.ts";
import { hubspotApiVersion, hubspotProvider } from "../src/extensions/hubspot/operations.ts";
import type { ProviderResponse } from "../src/extensions/provider.ts";

const record = {
  id: "123",
  properties: { email: "viewer@example.invalid", firstname: "Viewer", optional: null },
  createdAt: "2026-01-01T00:00:00Z",
  archived: false,
};
const response = (
  body: unknown,
  status = 200,
  headers: [string, string][] = [],
): ProviderResponse => ({ status, headers, body: Readable.from([JSON.stringify(body)]) });
function operation(name: string) {
  const value = hubspotProvider.operations.find((entry) => entry.name === `hubspot.${name}`);
  assert.ok(value, name);
  return value;
}

test("HubSpot scoped templates and operation contracts install without default write scopes or credentials", () => {
  assert.doesNotThrow(() => loadCatalog([privateApp, oauth]));
  assert.doesNotThrow(() => new Extensions({ providerPackages: [hubspotProvider] }));
  assert.equal(hubspotProvider.operations.length, 8);
  assert.equal(hubspotApiVersion, "2026-09");
  assert.deepEqual(oauth.definition.scopes, ["crm.objects.contacts.read"]);
  for (const method of hubspotProvider.operations) {
    assert.equal(method.input.safeParse(method.example).success, true);
    for (const key of ["token", "authorization", "headers", "host", "url", "client_secret"])
      assert.equal(
        method.input.safeParse({ ...(method.example as object), [key]: "override" }).success,
        false,
      );
  }
  for (const objectType of ["contacts", "companies", "deals", "tickets"])
    assert.equal(operation("objects.list").input.safeParse({ objectType }).success, true);
  for (const objectType of ["users", "../contacts", "custom", "contacts?token=x"])
    assert.equal(operation("objects.list").input.safeParse({ objectType }).success, false);
  assert.equal(
    operation("objects.get").input.safeParse({ objectType: "contacts", objectId: "123/../456" })
      .success,
    false,
  );
});

test("HubSpot OAuth maps expiring access and refresh credentials and definitive invalid grants through the existing protocol engine", () => {
  const definition = loadCatalog([oauth])[0]?.definition;
  const auth = definition?.authentication;
  assert.equal(auth?.method, "authorization_code");
  if (auth?.method !== "authorization_code") throw new Error("Expected OAuth");
  assert.equal(auth.tokenEndpoint, "https://api.hubapi.com/oauth/2026-09/token");
  assert.equal(auth.clientAuthentication.method, "client_secret_post");
  const now = new Date("2026-01-01T00:00:00Z");
  const reading = readTokens(
    auth.response,
    {
      status: 200,
      body: {
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
        expires_in: 1800,
        scopes: ["crm.objects.contacts.read"],
        hub_id: 123,
      },
    },
    now,
  );
  assert.equal(reading.kind, "ok");
  if (reading.kind === "ok")
    assert.deepEqual(reading.credential, {
      accessToken: "synthetic-access",
      refreshToken: "synthetic-refresh",
      expiresAt: "2026-01-01T00:30:00.000Z",
    });
  assert.deepEqual(
    readTokens(
      auth.response,
      { status: 400, body: { error: "invalid_grant", status: "BAD_REFRESH_TOKEN" } },
      now,
    ),
    { kind: "error", definitive: true, rejectsGrant: true },
  );
});

test("HubSpot record pages keep provider cursors and selected field encoding without following native links", async () => {
  const method = operation("objects.list");
  const input = method.input.parse({
    objectType: "contacts",
    properties: ["email", "firstname"],
    associations: ["companies", "deals"],
    limit: 50,
    after: "opaque+/cursor",
    archived: false,
  });
  const data = {
    results: [record],
    paging: {
      next: { after: "next-native", link: "https://ignored.example/?secret=not-forwarded" },
    },
  };
  let calls = 0;
  const result = await method.run({
    input,
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        assert.equal(request.host, "https://api.hubapi.com");
        assert.equal(request.method, "GET");
        assert.equal(
          request.path,
          "/crm/objects/2026-09/contacts?properties=email%2Cfirstname&associations=companies%2Cdeals&archived=false&limit=50&after=opaque%2B%2Fcursor",
        );
        return response(data);
      },
    },
  });
  assert.deepEqual(result, data);
  assert.equal(calls, 1);
});

test("HubSpot search validates exact operator fields, cursor boundaries, filters, sort and serialized request limits", async () => {
  const method = operation("objects.search");
  for (const filter of [
    { propertyName: "email", operator: "UNKNOWN", value: "x" },
    { propertyName: "email", operator: "EQ", values: ["x"] },
    { propertyName: "email", operator: "HAS_PROPERTY", value: "x" },
    { propertyName: "createdate", operator: "BETWEEN", value: "1" },
    { propertyName: "email", operator: "IN", value: "x" },
  ])
    assert.equal(
      method.input.safeParse({ objectType: "contacts", filterGroups: [{ filters: [filter] }] })
        .success,
      false,
    );
  for (const after of ["opaque", "10000", "-1", "999999999999999999999"])
    assert.equal(method.input.safeParse({ objectType: "contacts", after }).success, false);
  assert.equal(method.input.safeParse({ objectType: "contacts", limit: 201 }).success, false);
  assert.equal(
    method.input.safeParse({ objectType: "contacts", sorts: ["email", "firstname"] }).success,
    false,
  );
  assert.equal(
    method.input.safeParse({ objectType: "contacts", query: "x".repeat(3000) }).success,
    false,
  );
  const filters = Array.from({ length: 6 }, () => ({
    propertyName: "email",
    operator: "HAS_PROPERTY",
  }));
  assert.equal(
    method.input.safeParse({
      objectType: "contacts",
      filterGroups: Array.from({ length: 4 }, () => ({ filters })),
    }).success,
    false,
  );
  const input = method.input.parse({
    objectType: "deals",
    after: "20",
    limit: 20,
    properties: ["amount"],
    sorts: [{ propertyName: "createdate", direction: "DESCENDING" }],
    filterGroups: [
      { filters: [{ propertyName: "amount", operator: "BETWEEN", value: "10", highValue: "20" }] },
    ],
  });
  const data = { results: [record], total: 12000, paging: { next: { after: "40" } } };
  assert.deepEqual(
    await method.run({
      input,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          assert.equal(request.method, "POST");
          assert.equal(request.path, "/crm/objects/2026-09/deals/search");
          const body = JSON.parse(String(request.body));
          assert.equal(body.objectType, undefined);
          assert.equal(body.after, "20");
          assert.deepEqual(body.filterGroups, [
            {
              filters: [
                { propertyName: "amount", operator: "BETWEEN", value: "10", highValue: "20" },
              ],
            },
          ]);
          return response(data);
        },
      },
    }),
    data,
  );
});

test("HubSpot exact object mutation calls preserve explicit string cells and clearing without implicit fields or replay", async () => {
  for (const objectType of ["contacts", "companies", "deals", "tickets"]) {
    for (const name of ["objects.create", "objects.update"]) {
      const method = operation(name);
      const input = method.input.parse({
        objectType,
        ...(name.endsWith("update") ? { objectId: "123" } : {}),
        properties: { name: "Finding", description: "" },
      });
      let count = 0;
      assert.deepEqual(
        await method.run({
          input,
          options: {},
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request(request) {
              count++;
              assert.equal(request.method, name.endsWith("update") ? "PATCH" : "POST");
              assert.equal(
                request.path,
                `/crm/objects/2026-09/${objectType}${name.endsWith("update") ? "/123" : ""}`,
              );
              assert.deepEqual(JSON.parse(String(request.body)), {
                properties: { name: "Finding", description: "" },
              });
              return response(record, name.endsWith("update") ? 200 : 201);
            },
          },
        }),
        record,
      );
      assert.equal(count, 1);
    }
  }
});

test("HubSpot property metadata retains enumeration options and associations retain confirmed partial outcomes", async () => {
  const property = {
    name: "lifecyclestage",
    label: "Lifecycle stage",
    type: "enumeration",
    options: [{ label: "Customer", value: "customer", hidden: false }],
  };
  for (const [name, input, expectedPath, data] of [
    [
      "properties.list",
      { objectType: "contacts" },
      "/crm/properties/2026-09/contacts",
      { results: [property] },
    ],
    [
      "properties.get",
      { objectType: "contacts", propertyName: "lifecyclestage" },
      "/crm/properties/2026-09/contacts/lifecyclestage",
      property,
    ],
  ] as const) {
    const method = operation(name);
    assert.deepEqual(
      await method.run({
        input,
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            assert.equal(request.path, expectedPath);
            return response(data);
          },
        },
      }),
      data,
    );
  }
  const method = operation("associations.read-batch");
  const input = method.input.parse({
    fromObjectType: "contacts",
    toObjectType: "companies",
    inputs: [{ id: "123", after: "opaque+native" }, { id: "456" }],
  });
  const partial = {
    status: "COMPLETE",
    results: [
      {
        from: { id: "123" },
        to: [
          {
            toObjectId: 1,
            associationTypes: [{ category: "HUBSPOT_DEFINED", typeId: 1, label: null }],
          },
        ],
        paging: { next: { after: "next" } },
      },
    ],
    errors: [{ category: "OBJECT_NOT_FOUND", context: { id: ["456"] } }],
    numErrors: 1,
  };
  assert.deepEqual(
    await method.run({
      input,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          assert.equal(request.method, "POST");
          assert.equal(request.path, "/crm/associations/2026-09/contacts/companies/batch/read");
          assert.deepEqual(JSON.parse(String(request.body)), {
            inputs: [{ id: "123", after: "opaque+native" }, { id: "456" }],
          });
          return response(partial, 207);
        },
      },
    }),
    partial,
  );
  assert.equal(
    method.input.safeParse({
      fromObjectType: "contacts",
      toObjectType: "companies",
      inputs: [{ id: "123" }, { id: "123" }],
    }).success,
    false,
  );
});

test("HubSpot failures surface safe provider errors and wait hints without business retries", async () => {
  const method = operation("objects.create");
  for (const status of [401, 403, 404, 409, 429, 500]) {
    let calls = 0;
    await assert.rejects(
      method.run({
        input: method.example,
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response(
              { message: "private CRM value and credential", correlationId: "private" },
              status,
              [["retry-after", "11"]],
            );
          },
        },
      }),
      (error: unknown) => {
        assert.equal(
          (error as { code: string }).code,
          status === 429 ? "hubspot-rate-limited" : "hubspot-http-error",
        );
        assert.doesNotMatch((error as Error).message, /private|credential/);
        if (status === 429)
          assert.equal((error as { retryAfterSeconds: number }).retryAfterSeconds, 11);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    method.run({
      input: method.example,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ wrong: true });
        },
      },
    }),
    { code: "hubspot-invalid-response" },
  );
});
