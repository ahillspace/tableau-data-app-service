import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { trinoContinuation, trinoProvider } from "../src/extensions/trino/operations.ts";
import { destination } from "../src/router/router.ts";

const registry = new Extensions({ providerPackages: [trinoProvider] });
const options = {
  apiBase: "https://tenant.invalid/v1",
  catalog: "lake",
  schema: "business",
  reports: [
    {
      id: "report",
      relation: ["lake", "business", "sales"],
      columns: ["region", "total"],
      maxRows: 1000,
    },
  ],
};
const id = "20260101_000000_00001_abc";
const next = `https://tenant.invalid/v1/statement/executing/${id}/slug/1`;
const columns = [
  { name: "region", type: "varchar" },
  { name: "total", type: "double" },
];
const result = { id, columns, data: [["West", 10]], nextUri: next, stats: { state: "RUNNING" } };
const response = (
  body: unknown,
  status = 200,
  headers: [string, string][] = [] as [string, string][],
) => ({ status, headers, body: Readable.from([JSON.stringify(body)]) });
for (const auth of ["basic", "bearer"])
  for (const descriptor of trinoProvider.operations)
    test(`${auth} ${descriptor.name} registered statement wire`, async () => {
      const template = JSON.parse(
        readFileSync(
          new URL(`../src/catalog/templates/trino-${auth}.json`, import.meta.url),
          "utf8",
        ),
      );
      const checked = validateDefinition(
        { ...template.definition, id: `fixture-${auth}` },
        { siteIds: new Set() },
      );
      assert.deepEqual(checked.errors, []);
      const definition = {
        ...checked.definition,
        version: 1,
        generation: 1,
      } as ConnectionDefinition;
      const resolved = registry.resolve(
        descriptor.name,
        { contractMajor: 1, enabled: true, options },
        definition,
      );
      assert.ok(resolved.ready);
      const op = resolved.installed.operation;
      const page = descriptor.name.endsWith("page");
      const value = await op.run({
        input: op.input.parse(
          page
            ? { reportId: "report", queryId: id, nextUri: next, columns }
            : { reportId: "report" },
        ),
        options: op.options.parse(options),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(req) {
            assert.equal(
              destination(definition, req.path, req.host).url.origin,
              "https://tenant.invalid",
            );
            assert.equal(req.method, page ? "GET" : "POST");
            assert.equal(req.headers?.find(([k]) => k === "X-Trino-Catalog")?.[1], "lake");
            assert.ok(!req.headers?.some(([k]) => k === "X-Trino-Query-Data-Encoding"));
            if (!page)
              assert.equal(
                req.body,
                'SELECT "region", "total" FROM "lake"."business"."sales" LIMIT 1000',
              );
            return response(result);
          },
        },
      });
      op.output.parse(value);
    });
const op = trinoProvider.operations[1]!;
const run = (body: unknown, status = 200, headers: [string, string][] = []) =>
  op.run({
    input: op.input.parse({ reportId: "report", queryId: id, nextUri: next, columns }),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status, headers);
      },
    },
  });
test("continuation authority rejects other hosts, ports, identities and admin paths", () => {
  for (const uri of [
    next.replace("tenant.invalid", "evil.invalid"),
    next.replace("https:", "http:"),
    next.replace("tenant.invalid", "user@tenant.invalid"),
    next + "?token=secret",
    next.replace(id, "other"),
    "https://tenant.invalid/v1/query/admin",
    next.replace("/slug/1", "/%2F/1"),
  ])
    assert.equal(trinoContinuation(uri, options.apiBase, id), null);
  assert.ok(trinoContinuation(next, options.apiBase, id));
});
test("nextUri determines completion and query errors retain delivered rows", async () => {
  const complete = op.output.parse(
    await run({ ...result, nextUri: null, error: null, stats: { state: "RUNNING" } }),
  ) as { outcome: string };
  assert.equal(complete.outcome, "complete");
  const failed = op.output.parse(
    await run({
      ...result,
      error: {
        errorCode: 1,
        errorName: "USER_CANCELED",
        errorType: "USER_ERROR",
        message: "secret",
      },
    }),
  ) as { outcome: string; nextUri: string | null };
  assert.equal(failed.outcome, "partial-failed");
  assert.equal(failed.nextUri, null);
  assert.ok(!JSON.stringify(failed).includes("secret"));
});
test("untrusted nextUri and session updates stop continuation without discarding rows", async () => {
  for (const [body, headers] of [
    [{ ...result, nextUri: "https://evil.invalid" }, []],
    [result, [["X-Trino-Set-Session", "secret=value"]]],
  ] as [unknown, [string, string][]][]) {
    const parsed = op.output.parse(await run(body, 200, headers)) as {
      outcome: string;
      nextUri: null;
      data: unknown[];
    };
    assert.equal(parsed.outcome, "unsupported");
    assert.equal(parsed.nextUri, null);
    assert.equal(parsed.data.length, 1);
    assert.ok(!JSON.stringify(parsed).includes("secret"));
  }
});
test("malformed/unsafe data and throttle retain original confirmed query ID", async () => {
  for (const body of [
    { ...result, id: "other" },
    { ...result, data: [["West", 9007199254740992]] },
    {},
  ])
    await assert.rejects(
      () => run(body),
      (e: unknown) => {
        assert.equal((e as { confirmedResource?: { id: string } }).confirmedResource?.id, id);
        return true;
      },
    );
  await assert.rejects(() => run({}, 429));
});
