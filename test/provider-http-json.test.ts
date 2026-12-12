import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { readProviderJson } from "../src/extensions/http-json.ts";
import { ServiceError } from "../src/platform/errors.ts";

test("provider rate limits retain seconds and HTTP-date advice without retrying", async (context) => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  context.mock.timers.enable({ apis: ["Date"], now });
  for (const [header, seconds] of [
    ["12", 12],
    ["Thu, 01 Jan 2026 00:00:12 GMT", 12],
    ["Wed, 31 Dec 2025 23:59:59 GMT", 0],
    ["Thursday, 01-Jan-26 00:00:12 GMT", 12],
    ["Thu Jan  1 00:00:12 2026", 12],
    ["Wednesday, 01-Jan-70 00:00:00 GMT", (Date.UTC(2070, 0, 1) - now) / 1000],
    ["Tuesday, 01-Jan-75 00:00:00 GMT", (Date.UTC(2075, 0, 1) - now) / 1000],
    ["Monday, 30-Dec-75 00:00:00 GMT", 1_577_664_000],
    ["Wednesday, 01-Jan-76 00:00:00 GMT", (Date.UTC(2076, 0, 1) - now) / 1000],
    ["Thursday, 01-Jan-76 00:00:01 GMT", 0],
    ["Saturday, 01-Jan-77 00:00:00 GMT", 0],
    ["not a date", undefined],
    ["1.2", undefined],
    ["99999999999999999999", undefined],
    [undefined, undefined],
  ] as const) {
    const body = Readable.from(["unused"]);
    await assert.rejects(
      readProviderJson(
        { status: 429, headers: header === undefined ? [] : [["Retry-After", header]], body },
        "Fixture",
      ),
      (error) =>
        error instanceof ServiceError &&
        error.code === "fixture-rate-limited" &&
        error.retryAfterSeconds === seconds,
    );
    assert.equal(body.destroyed, true);
  }
});

test("integer-preserving readers retain native metadata outside the selected payload", async () => {
  const body =
    '{"id":9007199254740993,"result":{"records":[{"id":9007199254740993,"nested":[-9007199254740993],"fraction":1.25}],"total":9007199254740993}}';
  const response = () => ({ status: 200, headers: [], body: Readable.from([body]) });
  const native = JSON.parse(body);
  assert.deepEqual(await readProviderJson(response()), native);
  assert.deepEqual(
    await readProviderJson(response(), "Provider", { preserveUnsafeIntegers: true }),
    {
      id: "9007199254740993",
      result: {
        records: [{ id: "9007199254740993", nested: ["-9007199254740993"], fraction: 1.25 }],
        total: "9007199254740993",
      },
    },
  );
  assert.deepEqual(
    await readProviderJson(response(), "Provider", {
      preserveUnsafeIntegers: ["result", "records"],
    }),
    {
      id: native.id,
      result: {
        records: [{ id: "9007199254740993", nested: ["-9007199254740993"], fraction: 1.25 }],
        total: native.result.total,
      },
    },
  );
  assert.deepEqual(
    await readProviderJson(response(), "Provider", { preserveUnsafeIntegers: ["missing"] }),
    native,
  );
});
