import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionService } from "../src/connections/service.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { salesforceProvider } from "../src/extensions/salesforce/operations.ts";
import type { Principal } from "../src/identity/types.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import type { Outbound } from "../src/platform/outbound.ts";
import { destination, NativeRouter } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/salesforce.json", import.meta.url), "utf8"),
);
const tenantOrigin = "https://fixture.my.salesforce.com";
const checked = validateDefinition(
  { ...template.definition, id: "sf-bulk-fixture", apiHosts: [tenantOrigin] },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [salesforceProvider] });
const options = { tenantOrigin, apiVersion: "68.0" };
const jobId = "750000000000001AAA";
function op(name: string) {
  const r = registry.resolve(
    `salesforce.bulk.query.${name}`,
    { contractMajor: 1, enabled: true, options },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
const csv = (text: string, next = "null", count = 1) => ({
  status: 200,
  headers: [
    ["content-type", "text/csv; charset=UTF-8"],
    ["Sforce-Locator", next],
    ["Sforce-NumberOfRecords", String(count)],
  ] as [string, string][],
  body: Readable.from([text]),
});
test("Bulk query real registry lifecycle uses exact account/version and no upload or implicit polling", async () => {
  for (const [name, state, method] of [
    ["create", "UploadComplete", "POST"],
    ["get", "InProgress", "GET"],
    ["abort", "Aborted", "PATCH"],
  ] as const) {
    const o = op(name);
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          calls++;
          assert.equal(req.method, method);
          const url = destination(definition, req.path, req.host).url;
          assert.equal(
            url.pathname,
            `/services/data/v68.0/jobs/query${name === "create" ? "" : `/${jobId}`}`,
          );
          if (name === "create")
            assert.deepEqual(JSON.parse(req.body as string), {
              operation: "query",
              query: "SELECT Id, Name FROM Account",
              contentType: "CSV",
              columnDelimiter: "COMMA",
              lineEnding: "LF",
            });
          if (name === "abort")
            assert.deepEqual(JSON.parse(req.body as string), { state: "Aborted" });
          return response(
            { id: jobId, state, operation: "query", errorMessage: "private" },
            name === "create" ? 201 : 200,
          );
        },
      },
    });
    o.output.parse(result);
    assert.equal((result as { jobId: string }).jobId, jobId);
    assert.equal((result as { outcome: string }).outcome, name === "abort" ? "aborted" : "pending");
    assert.equal(JSON.stringify(result).includes("private"), false);
    assert.equal(calls, 1);
  }
});
test("CSV preserves quoted commas/newlines/escaped quotes, empty strings and opaque locator", async () => {
  const o = op("results");
  let calls = 0;
  const result = await o.run({
    input: o.input.parse({ jobId, locator: "opaque:+&", maxRecords: 2 }),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        calls++;
        const q = new URL(req.path, tenantOrigin).searchParams;
        assert.equal(q.get("locator"), "opaque:+&");
        assert.equal(q.get("maxRecords"), "2");
        assert.ok(req.headers?.some(([k, v]) => k === "accept" && v === "text/csv"));
        return csv(
          'Id,Name,Notes\r\n001,"A, B","line1\nline2 ""quoted"""\r\n002,,\r\n',
          "next:opaque",
          2,
        );
      },
    },
  });
  assert.deepEqual((result as { columns: unknown }).columns, ["Id", "Name", "Notes"]);
  assert.deepEqual((result as { rows: unknown }).rows, [
    ["001", "A, B", 'line1\nline2 "quoted"'],
    ["002", "", ""],
  ]);
  assert.equal((result as { locator: string }).locator, "next:opaque");
  assert.equal(calls, 1);
  o.output.parse(result);
});
test("terminal locator and header-only empty results preserve zero records", async () => {
  const o = op("results");
  const result = await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return csv("Id,Name\n", "null", 0);
      },
    },
  });
  assert.equal((result as { locator: unknown }).locator, null);
  assert.deepEqual((result as { rows: unknown }).rows, []);
  assert.equal((result as { numberOfRecords: number }).numberOfRecords, 0);
});
test("job states, failed HTTP and 429 retain identity and actual status without raw errors", async () => {
  const o = op("get");
  for (const [status, body, expected] of [
    [200, { id: jobId, state: "JobComplete" }, "complete"],
    [200, { id: jobId, state: "Failed", errorMessage: "private" }, "failed"],
    [404, [{ errorCode: "NOT_FOUND", message: "private" }], "error"],
    [429, { message: "private" }, "rate-limited"],
  ] as const) {
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return { ...response(body, status), headers: [["Retry-After", "30"]] };
        },
      },
    });
    assert.equal((result as { jobId: string }).jobId, jobId);
    assert.equal((result as { httpStatus: number }).httpStatus, status);
    assert.equal((result as { outcome: string }).outcome, expected);
    assert.equal(JSON.stringify(result).includes("private"), false);
    assert.equal(calls, 1);
  }
});
test("uncertain create is never replayed; confirmed ID survives invalid success metadata", async () => {
  const o = op("create");
  for (const confirmed of [false, true]) {
    let calls = 0;
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          if (!confirmed) throw new Error("private transport");
          return response({ id: jobId, state: "invalid", errorMessage: "private" });
        },
      },
    });
    assert.equal((result as { outcome: string }).outcome, "unknown");
    assert.equal((result as { jobId?: string }).jobId, confirmed ? jobId : undefined);
    assert.equal(JSON.stringify(result).includes("private"), false);
    assert.equal(calls, 1);
  }
});
test("bad CSV/count/type/oversized pages preserve job ID and fail explicitly", async () => {
  const o = op("results");
  for (const res of [
    csv('Id,Name\n1,"unterminated\n'),
    csv("Id,Name\n1,Two\n", "null", 2),
    { ...csv("Id\n1\n"), headers: [["content-type", "application/json"]] as [string, string][] },
    csv("Id,Id\n1,2\n"),
    csv("Id\n" + "x".repeat(8 * 1024 * 1024)),
  ]) {
    const result = await o.run({
      input: o.input.parse(o.example),
      options: o.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return res;
        },
      },
    });
    assert.equal((result as { jobId: string }).jobId, jobId);
    assert.ok(["unknown", "error"].includes((result as { outcome: string }).outcome));
    assert.equal((result as { rows?: unknown }).rows, undefined);
  }
});
test("version/host bindings and selectors reject unsafe input", () => {
  assert.throws(() =>
    destination(definition, "/services/data/v68.0/jobs/query", "https://other.my.salesforce.com"),
  );
  assert.equal(op("get").input.safeParse({ jobId: "../private" }).success, false);
  assert.equal(op("results").input.safeParse({ jobId, locator: "null" }).success, false);
  assert.equal(op("results").input.safeParse({ jobId, maxRecords: 10001 }).success, false);
  assert.equal(op("create").input.safeParse({ soql: "DELETE FROM Account" }).success, false);
});

test("CSV scalar text is never coerced and non-JSON HTTP errors remain confirmed failures", async () => {
  const o = op("results");
  const result = await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return csv("Id,Amount,Empty\n9007199254740993,0.10,\n");
      },
    },
  });
  assert.deepEqual((result as { rows: unknown }).rows, [["9007199254740993", "0.10", ""]]);
  const failed = await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return { status: 503, headers: [], body: Readable.from(["private upstream proxy text"]) };
      },
    },
  });
  assert.equal((failed as { outcome: string }).outcome, "error");
  assert.equal((failed as { httpStatus: number }).httpStatus, 503);
  assert.equal((failed as { jobId: string }).jobId, jobId);
  assert.equal(JSON.stringify(failed).includes("private"), false);
});

test("Bulk preserves a classified pre-dispatch rejection", async () => {
  const o = op("create");
  const failure = new ServiceError(409, "definition-changed", "Changed", { upstream: "not-sent" });
  await assert.rejects(
    o.run({
      input: o.input.parse(o.example),
      options: o.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        request: async () => {
          throw failure;
        },
      },
    }),
    (error) => error === failure,
  );
});

test("router-to-Bulk classifies checkout cancellation and failures before any outbound request", async () => {
  for (const failure of ["cancel", "database", "sign-in", "generation"] as const) {
    const controller = new AbortController();
    let outboundCalls = 0;
    let checkoutCalls = 0;
    const name = "salesforce.bulk.query.create";
    const bound = {
      ...definition,
      operations: { [name]: { contractMajor: 1, enabled: true, options } },
    };
    const connections = {
      definitions: { extensions: registry },
      appDefinitions: async () => [{ definition: bound, view: { status: "connected" } }],
      checkout: async (_principal: unknown, _id: string, signal: AbortSignal) => {
        checkoutCalls++;
        if (failure === "cancel") {
          controller.abort(new Error("private cancellation detail"));
          signal.throwIfAborted();
        }
        if (failure === "sign-in")
          throw new ServiceError(401, "sign-in-required", "private sign-in detail");
        if (failure === "generation") throw new ServiceError(409, "definition-changed", "Changed");
        throw new Error("private database detail");
      },
    } as unknown as ConnectionService;
    const router = new NativeRouter({
      connections,
      log: new Log(() => {}),
      outbound: {
        request: async () => {
          outboundCalls++;
          throw new Error("unexpected send");
        },
      } as unknown as Outbound,
    });
    await assert.rejects(
      router.capability(
        {} as Principal,
        bound.id,
        name,
        { soql: "SELECT Id FROM Account" },
        controller.signal,
      ),
      (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.upstream, "not-sent");
        assert.equal(
          error.code,
          failure === "generation" ? "definition-changed" : "capability-failed",
        );
        assert.doesNotMatch(error.message, /private/);
        return true;
      },
    );
    assert.equal(checkoutCalls, 1);
    assert.equal(outboundCalls, 0);
  }
});

test("router-to-Bulk retains uncertain create after an outbound send failure", async () => {
  const name = "salesforce.bulk.query.create";
  const bound = {
    ...definition,
    operations: { [name]: { contractMajor: 1, enabled: true, options } },
  };
  let outboundCalls = 0;
  const connections = {
    definitions: { extensions: registry },
    appDefinitions: async () => [{ definition: bound, view: { status: "connected" } }],
    checkout: async () => ({ definition: bound, connectionId: null, apply: () => {} }),
  } as unknown as ConnectionService;
  const router = new NativeRouter({
    connections,
    log: new Log(() => {}),
    outbound: {
      request: async () => {
        outboundCalls++;
        throw new Error("interrupted send");
      },
    } as unknown as Outbound,
  });
  const result = (await router.capability(
    {} as Principal,
    bound.id,
    name,
    { soql: "SELECT Id FROM Account" },
    new AbortController().signal,
  )) as { outcome: string; upstream: string };
  assert.equal(outboundCalls, 1);
  assert.equal(result.outcome, "unknown");
  assert.equal(result.upstream, "may-have-been-sent");
});
