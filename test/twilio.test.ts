import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import type {
  ConnectionDefinition,
  OutgoingRequest,
  StoredCredential,
} from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { twilioProvider } from "../src/extensions/twilio/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(
    new URL("../src/catalog/templates/twilio-messaging-basic.json", import.meta.url),
    "utf8",
  ),
);
const checked = validateDefinition(
  { ...template.definition, id: "twilio-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const accountSid = "AC" + "0".repeat(32),
  messageSid = "SM" + "0".repeat(32);
const config = { accountSid };
const registry = new Extensions({ providerPackages: [twilioProvider] });
function op(name: string) {
  const r = registry.resolve(
    `twilio.messaging.${name}`,
    { contractMajor: 1, enabled: true, options: config },
    definition,
  );
  assert.ok(r.ready);
  return r.installed.operation;
}
const message = {
  sid: messageSid,
  account_sid: accountSid,
  status: "delivered",
  direction: "outbound-api",
  date_created: "Fri, 24 May 2019 17:44:46 +0000",
  date_sent: null,
  date_updated: "Fri, 24 May 2019 17:44:50 +0000",
  price: "-0.00750",
  price_unit: "USD",
  num_segments: "1",
  error_code: null,
  body: "private",
  to: "+15551234567",
  from: "+15557654321",
};
const reply = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
const page = { page: 0, page_size: 50, start: 0, end: 0, next_page_uri: null };
test("registered Twilio message list projects PII and extracts opaque account-bound continuation", async () => {
  const o = op("messages.list");
  let calls = 0;
  const result = await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        calls++;
        assert.equal(req.method, "GET");
        const url = destination(definition, req.path, req.host).url;
        assert.equal(url.pathname, `/2010-04-01/Accounts/${accountSid}/Messages.json`);
        assert.equal(url.searchParams.get("DateSent>"), "2026-01-01");
        assert.equal(url.searchParams.get("DateSent<"), "2026-01-08");
        return reply({
          ...page,
          messages: [message],
          next_page_uri: `/2010-04-01/Accounts/${accountSid}/Messages.json?Page=1&PageToken=opaque%3Atoken`,
        });
      },
    },
  });
  o.output.parse(result);
  assert.equal(calls, 1);
  assert.equal((result as { nextPageToken: string }).nextPageToken, "opaque:token");
  assert.equal(JSON.stringify(result).includes("private"), false);
  assert.equal(JSON.stringify(result).includes("+1555"), false);
  assert.equal((result as { messages: { price: string }[] }).messages[0]?.price, "-0.00750");
});
test("message get preserves null sent/price fields and validates confirmed IDs", async () => {
  const o = op("messages.get");
  const result = await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.ok(req.path.endsWith(`/${messageSid}.json`));
        return reply({ ...message, price: null });
      },
    },
  });
  assert.equal((result as { message: { price: unknown } }).message.price, null);
  o.output.parse(result);
});
test("media list returns metadata without URLs or binary requests", async () => {
  const o = op("media.list");
  const result = await o.run({
    input: o.input.parse(o.example),
    options: o.options.parse(config),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(req) {
        assert.match(req.path, /\/Media\.json\?/);
        return reply({
          ...page,
          media_list: [
            {
              sid: "ME" + "0".repeat(32),
              parent_sid: messageSid,
              account_sid: accountSid,
              content_type: "image/jpeg",
              date_created: null,
              date_updated: null,
              uri: "https://private.invalid/image",
            },
          ],
        });
      },
    },
  });
  assert.equal(JSON.stringify(result).includes("private.invalid"), false);
  o.output.parse(result);
});
test("untrusted continuation, cross-account data, HTTP failures and malformed bodies fail once", async () => {
  const o = op("messages.list");
  for (const [status, body, code] of [
    [
      200,
      {
        ...page,
        messages: [message],
        next_page_uri: "https://untrusted.invalid/private?PageToken=x",
      },
      "twilio-invalid-response",
    ],
    [
      200,
      { ...page, messages: [{ ...message, account_sid: "AC" + "1".repeat(32) }] },
      "twilio-invalid-response",
    ],
    [200, {}, "twilio-invalid-response"],
    [403, { message: "private" }, "twilio-http-error"],
    [429, { message: "private" }, "twilio-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      o.run({
        input: o.input.parse(o.example),
        options: o.options.parse(config),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return reply(body, status);
          },
        },
      }),
      (e: unknown) => {
        assert.equal((e as { code: string }).code, code);
        assert.equal(String(e).includes("private"), false);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});
test("IE1 requires its saved exact destination and region-specific media is gated", async () => {
  assert.throws(() =>
    destination(
      definition,
      "/Accounts/" + accountSid + "/Messages.json",
      "https://api.dublin.ie1.twilio.com/2010-04-01",
    ),
  );
  const o = op("media.list");
  await assert.rejects(
    o.run({
      input: o.input.parse(o.example),
      options: o.options.parse({ ...config, region: "ie1" }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          assert.fail("no IE1 media request");
        },
      },
    }),
  );
});
test("Basic key SID/secret placement and invalid selectors", () => {
  const req = { method: "GET", target: "/", headers: [] } as OutgoingRequest;
  placeCredential(req, template.definition.credentialPlacement, {
    input: { kind: "basic", username: "SKsynthetic", password: "secret" },
  } as StoredCredential);
  assert.deepEqual(req.headers, [
    ["authorization", `Basic ${Buffer.from("SKsynthetic:secret").toString("base64")}`],
  ]);
  const o = op("messages.list");
  assert.equal(
    o.input.safeParse({ sentAfter: "2026-01-08", sentBefore: "2026-01-01" }).success,
    false,
  );
  assert.equal(
    o.input.safeParse({ sentAfter: "2026-01-01", sentBefore: "2027-01-01" }).success,
    false,
  );
  assert.equal(op("messages.get").input.safeParse({ messageSid: "../private" }).success, false);
  assert.equal(o.options.safeParse({ accountSid: "bad" }).success, false);
});
