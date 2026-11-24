import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/qlik-cloud.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { qlikCloudProvider } from "../src/extensions/qlik-cloud/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";

const options = { tenantOrigin: "https://example.us.qlikcloud.com", tenantId: "tenant-1" };
const op = (name: string) =>
  qlikCloudProvider.operations.find((operation) => operation.name === `qlik-cloud.${name}`)!;
const item = {
  id: "item-1",
  name: "Report",
  tenantId: "tenant-1",
  resourceType: "app",
  resourceId: "app-1",
  spaceId: "space-1",
  resourceLink: "https://private.invalid/token",
  resourceCustomAttributes: { secret: "private" },
};
async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  captures: ProviderRequest[] = [],
  status = 200,
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return {
            status,
            headers: [["retry-after", "6"]],
            body: Readable.from([JSON.stringify(body)]),
          };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
test("Qlik Cloud eight REST contracts and API-key preset bind exact commercial tenant origins", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [qlikCloudProvider] });
  assert.equal(qlikCloudProvider.operations.length, 8);
  for (const operation of qlikCloudProvider.operations) {
    operation.input.parse(operation.example);
    assert.deepEqual(operation.requirements?.authentication, ["static"]);
    for (const tenantOrigin of [
      "http://example.us.qlikcloud.com",
      "https://example.invalid",
      "https://example.us.qlikcloud.com/api/v1",
      "https://secret@example.us.qlikcloud.com",
      "https://example.us.qlikcloud.com:444",
    ])
      assert.equal(operation.options.safeParse({ ...options, tenantOrigin }).success, false);
  }
});
test("Qlik items/apps inventory preserves resource IDs and never returns remote links or custom attributes", async () => {
  for (const resource of ["items", "apps"]) {
    const captures: ProviderRequest[] = [];
    const result = (await run(
      `${resource}.list`,
      {
        data: [item],
        links: {
          next: {
            href: `/api/v1/items?next=opaque%2B%2F%3D&limit=1${resource === "apps" ? "&resourceType=app" : ""}`,
          },
        },
      },
      { limit: 1 },
      captures,
    )) as { data: object[]; next: string };
    assert.equal(result.next, "opaque+/=");
    assert.ok(!JSON.stringify(result).includes("private"));
    assert.equal(captures[0]?.host, "https://example.us.qlikcloud.com/api/v1");
    assert.equal(captures[0]?.method, "GET");
    const query = new URL(captures[0]!.path, options.tenantOrigin).searchParams;
    assert.equal(query.get("resourceType"), resource === "apps" ? "app" : null);
  }
  await assert.rejects(run("items.list", { data: [{ ...item, tenantId: "other" }], links: {} }));
  await assert.rejects(
    run("apps.list", { data: [{ ...item, resourceType: "automation" }], links: {} }),
  );
});
test("Qlik collections/spaces get/list project tenant records and app get preserves reload/publication distinctions", async () => {
  for (const [resource, record] of [
    [
      "collections",
      { id: "record-1", name: "Finance", tenantId: "tenant-1", type: "public", itemCount: 2 },
    ],
    ["spaces", { id: "record-1", name: "Reporting", tenantId: "tenant-1", type: "managed" }],
  ] as const) {
    assert.deepEqual(
      await run(
        `${resource}.get`,
        { ...record, ownerId: "private", links: { self: { href: "https://private.invalid" } } },
        { id: "record-1" },
      ),
      record,
    );
    assert.deepEqual(await run(`${resource}.list`, { data: [record], links: {} }), {
      data: [record],
      next: null,
    });
  }
  const attributes = {
    id: "app-1",
    name: "Report",
    published: false,
    publishTime: "2026-11-24T00:00:00Z",
    lastReloadTime: "2026-11-23T00:00:00Z",
    hasSectionAccess: true,
  };
  assert.deepEqual(
    await run(
      "apps.get",
      {
        attributes: {
          ...attributes,
          owner: "private",
          custom: { token: "private" },
          thumbnail: "https://private.invalid",
        },
        privileges: ["exportdata"],
      },
      { id: "app-1" },
    ),
    { attributes },
  );
  await assert.rejects(run("items.get", item, { id: "other" }));
});
test("Qlik pagination rejects external/mismatched/repeated links rather than fetching arbitrary origins", async () => {
  for (const href of [
    "https://evil.invalid/api/v1/items?next=x",
    "/api/v1/spaces?next=x",
    "/api/v1/items?next=x&token=secret",
    "/api/v1/items?next=x&next=y",
    "/api/v1/items?next=same",
  ])
    await assert.rejects(
      run("items.list", { data: [], links: { next: { href } } }, { next: "same" }),
    );
});
test("Qlik rate limits and permission denials preserve status without raw provider data or retry", async () => {
  for (const status of [401, 403, 429])
    await assert.rejects(
      run("items.list", { message: "private" }, {}, [], status),
      (error) =>
        error instanceof ServiceError &&
        error.upstreamStatus === status &&
        !error.message.includes("private") &&
        (status !== 429 || error.retryAfterSeconds === 6),
    );
});
