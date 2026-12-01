import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { z } from "zod";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { terraformProvider } from "../src/extensions/terraform/operations.ts";
import { destination } from "../src/router/router.ts";

const registry = new Extensions({ providerPackages: [terraformProvider] });
const options = {
  organization: "business",
  workspaces: [{ id: "ws-example", name: "production" }],
};
const workspace = {
  id: "ws-example",
  type: "workspaces",
  attributes: { name: "production", "terraform-version": "1.10.0", description: "secret" },
};
const run = {
  id: "run-example",
  type: "runs",
  attributes: { status: "applied", message: "secret" },
  relationships: { workspace: { data: { id: "ws-example", type: "workspaces" } } },
};
const state = {
  id: "sv-example",
  relationships: run.relationships,
  type: "state-versions",
  attributes: {
    serial: 1,
    status: "finalized",
    "hosted-state-download-url": "https://secret.invalid",
    resources: [{ secret: "value" }],
  },
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const templateId of ["hcp-terraform-token", "terraform-enterprise-token"])
  for (const descriptor of terraformProvider.operations)
    test(`${templateId} ${descriptor.name} registered metadata wire`, async () => {
      const template = JSON.parse(
        readFileSync(
          new URL(`../src/catalog/templates/${templateId}.json`, import.meta.url),
          "utf8",
        ),
      );
      const checked = validateDefinition(
        { ...template.definition, id: templateId },
        { siteIds: new Set() },
      );
      assert.deepEqual(checked.errors, []);
      const definition = {
        ...checked.definition,
        version: 1,
        generation: 1,
      } as ConnectionDefinition;
      const opts = { ...options, apiBase: template.definition.apiHosts[0] };
      const resolved = registry.resolve(
        descriptor.name,
        { contractMajor: 1, enabled: true, options: opts },
        definition,
      );
      assert.ok(resolved.ready);
      const op = resolved.installed.operation;
      const single = descriptor.name.endsWith("get");
      const row = descriptor.name.includes("workspaces")
        ? workspace
        : descriptor.name.includes("runs")
          ? run
          : state;
      const result = await op.run({
        input: op.input.parse(op.example),
        options: op.options.parse(opts),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(req) {
            const url = destination(definition, req.path, req.host).url;
            assert.equal(req.method, "GET");
            assert.equal(url.origin, new URL(opts.apiBase).origin);
            if (descriptor.name.includes("state-versions")) {
              assert.equal(url.pathname, "/api/v2/state-versions");
              assert.equal(url.searchParams.get("filter[organization][name]"), "business");
              assert.equal(url.searchParams.get("filter[workspace][name]"), "production");
            }
            return response({
              data: single ? row : [row],
              links: { next: "https://evil.invalid" },
            });
          },
        },
      });
      z.json().parse(op.output.parse(result));
      if (descriptor.name.endsWith("state-versions.list"))
        assert.deepEqual(result, {
          httpStatus: 200,
          data: [
            { id: state.id, type: state.type, attributes: { serial: 1, status: "finalized" } },
          ],
        });
      assert.ok(!JSON.stringify(result).includes("secret"));
      assert.ok(!JSON.stringify(result).includes("evil"));
    });
const op = terraformProvider.operations[3]!;
const opts = { ...options, apiBase: "https://app.terraform.io/api/v2" };
test("run relationship enforces bound workspace and errors never return metadata", async () => {
  for (const [body, status] of [
    [
      {
        data: {
          ...run,
          relationships: { workspace: { data: { id: "ws-other", type: "workspaces" } } },
        },
      },
      200,
    ],
    [{ errors: [{ detail: "secret" }] }, 403],
    [{}, 429],
  ] as const)
    await assert.rejects(() =>
      op.run({
        input: op.input.parse(op.example),
        options: op.options.parse(opts),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            return response(body, status);
          },
        },
      }),
    );
});
test("unbound workspace fails before request and no secret-bearing routes are exposed", async () => {
  const list = terraformProvider.operations[2]!;
  let calls = 0;
  await assert.rejects(() =>
    list.run({
      input: list.input.parse({ workspaceId: "ws-other" }),
      options: list.options.parse(opts),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return response({});
        },
      },
    }),
  );
  assert.equal(calls, 0);
  assert.equal(
    terraformProvider.operations.some((o) => /download|outputs|variables|apply/.test(o.name)),
    false,
  );
});

test("state-version pages require the requested workspace relationship on every row", async () => {
  const list = terraformProvider.operations.find(
    (entry) => entry.name === "terraform.state-versions.list",
  )!;
  for (const [relationships, code] of [
    [
      { workspace: { data: { id: "ws-other", type: "workspaces" } } },
      "terraform-resource-mismatch",
    ],
    [undefined, "terraform-invalid-response"],
    [{ workspace: { data: { id: "ws-example", type: "runs" } } }, "terraform-invalid-response"],
  ] as const) {
    await assert.rejects(
      () =>
        list.run({
          input: list.input.parse({ workspaceId: "ws-example" }),
          options: list.options.parse({
            ...opts,
            workspaces: [...options.workspaces, { id: "ws-other", name: "other" }],
          }),
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              return response({ data: [state, { ...state, id: "sv-second", relationships }] });
            },
          },
        }),
      { code },
    );
  }
});

test("state-version pagination requires a workspace-verified row", async () => {
  const list = terraformProvider.operations.find(
    (entry) => entry.name === "terraform.state-versions.list",
  )!;
  const meta = { pagination: { "current-page": 2, "next-page": null, "total-count": 19 } };
  for (const data of [[], [state]]) {
    const result = await list.run({
      input: list.input.parse({ workspaceId: "ws-example", page: 2 }),
      options: list.options.parse(opts),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ data, meta });
        },
      },
    });
    assert.deepEqual(
      result,
      data.length
        ? {
            httpStatus: 200,
            data: [
              { id: state.id, type: state.type, attributes: { serial: 1, status: "finalized" } },
            ],
            meta,
          }
        : { httpStatus: 200, data: [] },
    );
  }
});
