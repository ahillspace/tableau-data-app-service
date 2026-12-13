import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/aws-cloudwatch-logs.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { cloudWatchLogsProvider } from "../src/extensions/aws-cloudwatch-logs/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  region: "us-east-1",
  logGroupName: "/reports/service",
  logStreamNames: ["reporting"],
  fields: ["service", "duration"],
};
const window = { startTime: 1000, endTime: 2000 };
const op = (name: string) =>
  cloudWatchLogsProvider.operations.find((o) => o.name === `aws-cloudwatch-logs.events.${name}`)!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  captures: ProviderRequest[] = [],
  config: unknown = options,
  status = 200,
  headers: [string, string][] = [],
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: operation.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        captures.push(r);
        return { status, headers, body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
}
test("CloudWatch group-bound projection templates and two schemas discover", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [cloudWatchLogsProvider] });
  assert.deepEqual(template.definition.credentialPlacement, {
    kind: "aws-sigv4",
    service: "logs",
    region: "us-east-1",
  });
  for (const o of cloudWatchLogsProvider.operations) o.input.parse(o.example);
  assert.equal(cloudWatchLogsProvider.operations.length, 2);
});
test("FilterLogEvents fixes group/streams/pattern/unmask and strips raw/unselected message data", async () => {
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "filter",
      window,
      {
        events: [
          {
            eventId: "event",
            timestamp: 1100,
            ingestionTime: 1200,
            logStreamName: "reporting",
            message: JSON.stringify({
              service: "checkout",
              duration: 12.5,
              password: "private",
              message: "raw private",
            }),
          },
        ],
        nextToken: "next",
      },
      captures,
      { ...options, filterPattern: '{ $.service = "checkout" }' },
    ),
    {
      events: [
        {
          eventId: "event",
          timestamp: 1100,
          ingestionTime: 1200,
          logStreamName: "reporting",
          fields: { service: "checkout", duration: 12.5 },
          projectionStatus: "projected",
          missingFields: [],
        },
      ],
      nextToken: "next",
      partial: false,
    },
  );
  assert.equal(captures[0]?.host, "https://logs.us-east-1.amazonaws.com");
  assert.equal(captures[0]?.method, "POST");
  assert.equal(captures[0]?.path, "/");
  assert.deepEqual(captures[0]?.headers, [
    ["content-type", "application/x-amz-json-1.1"],
    ["x-amz-target", "Logs_20140328.FilterLogEvents"],
  ]);
  const body = JSON.parse(String(captures[0]?.body));
  assert.equal(body.logGroupName, options.logGroupName);
  assert.deepEqual(body.logStreamNames, ["reporting"]);
  assert.equal(body.unmask, false);
  assert.equal(body.filterPattern, '{ $.service = "checkout" }');
  assert.equal(body.startFromHead, true);
});
test("invalid/non-object JSON stays explicit partial metadata and never falls back to raw text", async () => {
  const result = await run("filter", window, {
    events: [
      { timestamp: 1100, logStreamName: "reporting", message: "secret plaintext" },
      { timestamp: 1200, logStreamName: "reporting", message: "42" },
      { timestamp: 1300, logStreamName: "reporting", message: '{"service":"checkout"}' },
    ],
  });
  assert.deepEqual(result, {
    events: [
      {
        timestamp: 1100,
        logStreamName: "reporting",
        fields: {},
        projectionStatus: "invalid-json",
        missingFields: ["service", "duration"],
      },
      {
        timestamp: 1200,
        logStreamName: "reporting",
        fields: {},
        projectionStatus: "not-object",
        missingFields: ["service", "duration"],
      },
      {
        timestamp: 1300,
        logStreamName: "reporting",
        fields: { service: "checkout" },
        projectionStatus: "projected",
        missingFields: ["duration"],
      },
    ],
    nextToken: null,
    partial: true,
  });
  assert.equal(JSON.stringify(result).includes("secret"), false);
  const invalidNumber = await run("filter", window, {
    events: [
      {
        timestamp: 1400,
        logStreamName: "reporting",
        message: '{"service":"checkout","duration":1e999}',
      },
    ],
  });
  assert.deepEqual(invalidNumber, {
    events: [
      {
        timestamp: 1400,
        logStreamName: "reporting",
        fields: {},
        projectionStatus: "invalid-json",
        missingFields: ["service", "duration"],
      },
    ],
    nextToken: null,
    partial: true,
  });
});
test("get forward paging stops only at repeated token while filter empty pages retain next token", async () => {
  assert.deepEqual(
    await run(
      "get",
      { ...window, logStreamName: "reporting" },
      { events: [], nextForwardToken: "forward", nextBackwardToken: "back" },
    ),
    { events: [], nextToken: "forward", partial: false },
  );
  assert.deepEqual(
    await run(
      "get",
      { ...window, logStreamName: "reporting", nextToken: "forward" },
      { events: [], nextForwardToken: "forward", nextBackwardToken: "back" },
    ),
    { events: [], nextToken: null, partial: false },
  );
  assert.deepEqual(await run("filter", window, { events: [], nextToken: "next" }), {
    events: [],
    nextToken: "next",
    partial: false,
  });
  await assert.rejects(
    run("filter", { ...window, nextToken: "same" }, { events: [], nextToken: "same" }),
    { code: "aws-cloudwatch-logs-invalid-response" },
  );
});
test("viewer cannot broaden source, bypass fixed filter or request unmask/raw messages", async () => {
  const captures: ProviderRequest[] = [];
  await assert.rejects(run("get", { ...window, logStreamName: "other" }, {}, captures), {
    code: "invalid-input",
    upstream: "not-sent",
  });
  assert.equal(captures.length, 0);
  for (const extra of [
    { logGroupName: "other" },
    { logGroupIdentifier: "arn:aws:logs:other" },
    { unmask: true },
    { fields: ["message"] },
    { filterPattern: "anything" },
  ])
    assert.equal(op("filter").input.safeParse({ ...window, ...extra }).success, false);
  assert.equal(op("filter").input.safeParse({ ...window, endTime: 86401001 }).success, false);
  await assert.rejects(
    run("filter", window, { events: [{ timestamp: 1100, logStreamName: "other", message: "{}" }] }),
    { code: "aws-cloudwatch-logs-invalid-response" },
  );
});
test("throttles, permissions and malformed envelopes do not replay or leak messages", async () => {
  const captures: ProviderRequest[] = [];
  await assert.rejects(
    run(
      "filter",
      window,
      { __type: "aws#ThrottlingException", message: "private" },
      captures,
      options,
      400,
    ),
    { code: "aws-cloudwatch-logs-rate-limited", upstreamStatus: 400 },
  );
  assert.equal(captures.length, 1);
  await assert.rejects(run("filter", window, "ignored", [], options, 429, [["Retry-After", "6"]]), {
    code: "aws-cloudwatch-logs-rate-limited",
    retryAfterSeconds: 6,
  });
  await assert.rejects(
    run(
      "filter",
      window,
      { __type: "AccessDeniedException", message: "private" },
      [],
      options,
      403,
    ),
    { code: "aws-cloudwatch-logs-http-error", upstreamStatus: 403 },
  );
  await assert.rejects(run("get", { ...window, logStreamName: "reporting" }, { events: [] }), {
    code: "aws-cloudwatch-logs-invalid-response",
  });
});

test("CloudWatch rejects unsafe selected integers including nested values while preserving peers", async () => {
  const result = (await run("filter", window, {
    events: [
      { timestamp: 1100, logStreamName: "reporting", message: '{"duration":9007199254740993}' },
      {
        timestamp: 1200,
        logStreamName: "reporting",
        message: '{"duration":{"nested":[9007199254740993]}}',
      },
      { timestamp: 1300, logStreamName: "reporting", message: '{"duration":12.5}' },
    ],
  })) as { events: { fields: unknown; projectionStatus: string }[]; partial: boolean };
  assert.equal(result.partial, true);
  for (const event of result.events.slice(0, 2)) {
    assert.equal(event.projectionStatus, "invalid-json");
    assert.deepEqual(event.fields, {});
  }
  assert.equal(result.events[2]!.projectionStatus, "projected");
  assert.deepEqual(result.events[2]!.fields, { duration: 12.5 });
});

test("CloudWatch binding contracts reserve filterPattern for filter and keep get available without it", async () => {
  const registry = new Extensions({ providerPackages: [cloudWatchLogsProvider] });
  const checked = validateDefinition(
    { ...template.definition, id: template.id },
    { siteIds: new Set() },
  );
  assert.deepEqual(checked.errors, []);
  assert.ok(checked.definition);
  const definition = checked.definition;
  const get = registry.operationContract(cloudWatchLogsProvider.id, op("get").name)!;
  const filter = registry.operationContract(cloudWatchLogsProvider.id, op("filter").name)!;
  assert.equal(Object.hasOwn(get.options.properties as object, "filterPattern"), false);
  assert.equal(get.options.additionalProperties, false);
  assert.equal(Object.hasOwn(filter.options.properties as object, "filterPattern"), true);
  for (const filterPattern of ["ERROR", ""]) {
    const binding = { enabled: true, contractMajor: 1, options: { ...options, filterPattern } };
    assert.ok(
      registry.validateBindings({
        ...definition,
        operations: { [op("get").name]: binding },
      }).errors.length > 0,
    );
    const resolved = registry.resolve(op("get").name, binding, definition);
    assert.equal(resolved.ready, false);
    assert.equal(resolved.ready ? undefined : resolved.reason, "operation-options-invalid");
  }
  for (const name of ["get", "filter"]) {
    const operation = op(name);
    const config = name === "filter" ? { ...options, filterPattern: "ERROR" } : options;
    const binding = { enabled: true, contractMajor: 1, options: config };
    assert.deepEqual(
      registry.validateBindings({
        ...definition,
        operations: { [operation.name]: binding },
      }).errors,
      [],
    );
    const resolved = registry.resolve(operation.name, binding, definition);
    assert.ok(resolved.ready);
    let sent: Record<string, unknown> | undefined;
    operation.output.parse(
      await operation.run({
        input: operation.input.parse({
          ...window,
          ...(name === "get" ? { logStreamName: "reporting" } : {}),
        }),
        options: resolved.options,
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            sent = JSON.parse(request.body as string);
            const body =
              name === "get"
                ? { events: [], nextForwardToken: "forward", nextBackwardToken: "back" }
                : { events: [] };
            return { status: 200, headers: [], body: Readable.from([JSON.stringify(body)]) };
          },
        },
      }),
    );
    assert.ok(sent);
    assert.equal(sent.filterPattern, name === "filter" ? "ERROR" : undefined);
    assert.equal(sent.unmask, false);
  }
});
