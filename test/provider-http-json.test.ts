import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import {
  readProviderBytes,
  readProviderJson,
  readProviderJsonBody,
  readProviderJsonLines,
  readProviderText,
} from "../src/extensions/http-json.ts";
import type { ProviderResponse } from "../src/extensions/provider.ts";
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

function response(chunks: Buffer[], status = 200): ProviderResponse {
  return { status, headers: [], body: Readable.from(chunks) };
}
const jsonLines = (reply: ProviderResponse, provider: string) =>
  readProviderJsonLines(reply, 2, provider);
const jsonReaders = [readProviderJson, readProviderJsonBody, jsonLines];

test("JSON readers reject malformed UTF-8 instead of changing record identifiers", async () => {
  for (const invalid of [
    [0x80],
    [0xc0, 0xaf],
    [0xe2, 0x82],
    [0xed, 0xa0, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
  ]) {
    const chunks = [Buffer.from('{"custom_id":"row-'), Buffer.from(invalid), Buffer.from('"}')];
    for (const read of jsonReaders)
      await assert.rejects(read(response(chunks), "Fixture"), (error) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.status, 502);
        assert.equal(error.code, "fixture-invalid-response");
        assert.equal(error.upstream, "may-have-been-sent");
        assert.equal(error.message, "Fixture returned an invalid JSON response");
        return true;
      });
  }
});

test("JSON readers preserve split UTF-8 and valid replacement characters and reject BOMs", async () => {
  const row = { custom_id: "row-�-é-漢-😀" };
  const bytes = Buffer.from(JSON.stringify(row));
  const chunks = Array.from(bytes, (byte) => Buffer.from([byte]));
  assert.deepEqual(await readProviderJson(response(chunks), "Fixture"), row);
  assert.deepEqual(await readProviderJsonBody(response(chunks, 400), "Fixture"), row);
  assert.deepEqual(await readProviderJsonLines(response(chunks), 2, "Fixture"), [row]);
  for (const read of jsonReaders)
    await assert.rejects(read(response([Buffer.from([0xef, 0xbb, 0xbf]), bytes]), "Fixture"), {
      code: "fixture-invalid-response",
    });
});

test("bounded readers retain byte limits and status handling before JSON decoding", async () => {
  const maximumBytes = 8 * 1024 * 1024;
  const bytes = Buffer.from('"' + "é".repeat((maximumBytes - 2) / 2) + '"');
  assert.equal(bytes.length, maximumBytes);
  for (const read of [...jsonReaders, readProviderText, readProviderBytes]) {
    await read(response([bytes]), "Fixture");
    const oversized = response([bytes, Buffer.from(" ")]);
    await assert.rejects(read(oversized, "Fixture"), { code: "fixture-response-too-large" });
    assert.equal(oversized.body.destroyed, true);
  }
  for (const read of [readProviderJson, jsonLines, readProviderText, readProviderBytes]) {
    const failed = response([Buffer.from([0x80])], 503);
    await assert.rejects(read(failed, "Fixture"), {
      code: "fixture-http-error",
      upstreamStatus: 503,
    });
    assert.equal(failed.body.destroyed, true);
  }
});

test("plain text acknowledgments and binary exports retain their own decoding behavior", async () => {
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x6f, 0x6b, 0x80]);
  assert.deepEqual(await readProviderBytes(response([bytes]), "Fixture"), bytes);
  assert.equal(await readProviderText(response([bytes]), "Fixture"), "\ufeffok�");
  assert.equal(await readProviderText(response([Buffer.from("ok")]), "Slack"), "ok");
});

test("integer preservation selects document fields across an explicit array segment", async () => {
  const text =
    '{"result":[{"_id":9007199254740993,"_createdAt":9007199254740993,"fields":{"id":9007199254740993,"values":[-9007199254740993,9.007199254740993e15,1.25,"9007199254740993"],"0":9007199254740993}}, {"_id":"9007199254740993","fields":{"id":9007199254740993}}],"ms":9007199254740993}';
  const read = (body: string, path: readonly (string | null)[]) =>
    readProviderJson({ status: 200, headers: [], body: Readable.from([body]) }, "Provider", {
      preserveUnsafeIntegers: path,
    });
  const native = JSON.parse(text);
  const actual = await read(text, ["result", null, "fields"]);
  assert.deepEqual(actual, {
    ...native,
    result: [
      {
        ...native.result[0],
        fields: {
          id: "9007199254740993",
          values: ["-9007199254740993", "9.007199254740993e15", 1.25, "9007199254740993"],
          "0": "9007199254740993",
        },
      },
      { ...native.result[1], fields: { id: "9007199254740993" } },
    ],
  });
  for (const wrong of [
    '{"result":{"fields":{"id":9007199254740993}}}',
    '{"result":[null,9007199254740993,{"other":{"id":9007199254740993}}]}',
    '{"elsewhere":[{"fields":{"id":9007199254740993}}]}',
  ])
    assert.deepEqual(await read(wrong, ["result", null, "fields"]), JSON.parse(wrong));
  const keyed = '{"result":{"null":{"id":9007199254740993},"0":{"id":9007199254740993}}}';
  assert.deepEqual(await read(keyed, ["result", "null"]), {
    result: { null: { id: "9007199254740993" }, "0": { id: JSON.parse(keyed).result["0"].id } },
  });
  assert.deepEqual(await read(keyed, ["result", "0"]), {
    result: { null: { id: JSON.parse(keyed).result.null.id }, "0": { id: "9007199254740993" } },
  });
});

test("bounded provider readers classify body timeouts and interruptions", async () => {
  for (const read of [...jsonReaders, readProviderText, readProviderBytes]) {
    for (const [transportCode, status, code] of [
      ["UND_ERR_BODY_TIMEOUT", 504, "upstream-timeout"],
      ["ECONNRESET", 502, "upstream-interrupted"],
    ] as const) {
      const body = Readable.from(
        (async function* () {
          yield Buffer.from('{"id":');
          throw Object.assign(new Error("synthetic body failure"), { code: transportCode });
        })(),
      );
      await assert.rejects(read({ status: 200, headers: [], body }, "Fixture"), {
        status,
        code,
        upstream: "may-have-been-sent",
      });
      assert.equal(body.destroyed, true);
    }
  }
});
