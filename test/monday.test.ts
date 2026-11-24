import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/monday.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { mondayApiVersion, mondayProvider } from "../src/extensions/monday/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const operation = (name: string) => {
  const op = mondayProvider.operations.find((o) => o.name === `monday.${name}`);
  assert.ok(op);
  return op;
};
async function run(
  name: string,
  input: unknown,
  body: unknown,
  inspect?: (r: ProviderRequest) => void,
  status = 200,
  headers: [string, string][] = [],
) {
  const op = operation(name);
  let calls = 0;
  const result = await op.run({
    input: op.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        inspect?.(request);
        return { status, headers, body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  assert.equal(calls, 1);
  return result;
}
test("monday.com installs personal-token template and fixed opt-in reads", () => {
  assert.equal(loadCatalog([template]).length, 1);
  assert.deepEqual(template.definition.credentialPlacement, {
    kind: "header",
    name: "Authorization",
  });
  assert.doesNotThrow(() => new Extensions({ providerPackages: [mondayProvider] }));
  assert.equal(mondayProvider.operations.length, 6);
  for (const op of mondayProvider.operations) assert.ok(op.input.safeParse(op.example).success);
  assert.equal(
    operation("items.get").input.safeParse({ ids: ["123"], query: "mutation { delete_board }" })
      .success,
    false,
  );
  assert.equal(
    operation("items.get").input.safeParse({ ids: Array(101).fill("123") }).success,
    false,
  );
  assert.equal(
    operation("items.page").input.safeParse({ board_id: "123", limit: 501 }).success,
    false,
  );
});
test("monday.com board metadata wire pins version and preserves columns/groups", async () => {
  const result = await run(
    "boards.get",
    { ids: ["123"] },
    {
      data: {
        boards: [
          {
            id: "123",
            name: "Portfolio",
            columns: [{ id: "status", type: "status", settings_str: '{"labels":{"1":"Done"}}' }],
            groups: [{ id: "topics", title: "Projects" }],
            url: "omitted",
          },
        ],
        complexity: { before: 100, query: 5, after: 95, reset_in_x_seconds: 30 },
      },
    },
    (r) => {
      assert.equal(r.host, "https://api.monday.com");
      assert.equal(r.path, "/v2");
      assert.equal(r.method, "POST");
      assert.ok(r.headers?.some(([k, v]) => k === "API-Version" && v === mondayApiVersion));
      const body = JSON.parse(String(r.body));
      assert.deepEqual(body.variables, { ids: ["123"] });
      assert.match(body.query, /query\(/);
      assert.doesNotMatch(body.query, /mutation/);
    },
  );
  assert.equal((result as any).outcome, "success");
  assert.equal((result as any).data.boards[0].url, undefined);
  assert.equal((result as any).data.complexity.query, 5);
});
test("monday.com items keep raw JSON column values distinct from display and explicit cursor", async () => {
  const cursor = 'opaque"+/=';
  const result = await run(
    "items.next-page",
    { cursor, column_ids: ["status"] },
    {
      data: {
        next_items_page: {
          cursor: null,
          items: [
            {
              id: "1",
              name: "Task",
              column_values: [{ id: "status", type: "status", text: "Done", value: '{"index":1}' }],
            },
          ],
        },
      },
    },
    (r) => {
      const body = JSON.parse(String(r.body));
      assert.equal(body.variables.cursor, cursor);
      assert.ok(!body.query.includes(cursor));
      assert.match(body.query, /next_items_page/);
    },
  );
  assert.equal((result as any).data.next_items_page.cursor, null);
  assert.equal((result as any).data.next_items_page.items[0].column_values[0].value, '{"index":1}');
});
test("monday.com GraphQL partial data and safe codes retain failure without provider diagnostics", async () => {
  const result = await run(
    "boards.list",
    {},
    {
      data: { boards: [{ id: "123", name: "Visible" }, null] },
      errors: [
        {
          message: "token=secret",
          path: ["boards", 1],
          extensions: { code: "UserUnauthorizedException", error_data: { token: "secret" } },
        },
      ],
    },
  );
  assert.equal((result as any).outcome, "partial");
  assert.equal((result as any).errors[0].code, "UserUnauthorizedException");
  assert.ok(!JSON.stringify(result).includes("secret"));
  const failed = await run(
    "boards.list",
    {},
    {
      data: { boards: null },
      errors: [{ extensions: { code: "COMPLEXITY_BUDGET_EXHAUSTED", retry_in_seconds: 12 } }],
    },
  );
  assert.equal((failed as any).outcome, "error");
  assert.equal((failed as any).retryAfterSeconds, 12);
});
test("monday.com transport and GraphQL failures do not replay", async () => {
  const result = await run(
    "items.get",
    { ids: ["1"] },
    { errors: [{ extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] },
    undefined,
    400,
  );
  assert.equal((result as any).outcome, "error");
  assert.equal((result as any).httpStatus, 400);
  await assert.rejects(run("boards.list", {}, {}, undefined, 429, [["Retry-After", "15"]]), {
    code: "monday-rate-limited",
    retryAfterSeconds: 15,
  });
  await assert.rejects(run("boards.list", {}, {}, undefined, 403), { code: "monday-http-error" });
  await assert.rejects(run("boards.list", {}, { data: { boards: "invalid" } }), {
    code: "monday-invalid-response",
  });
});
