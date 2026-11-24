import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { slackPublicOperations } from "../src/extensions/slack/public.ts";
import { ServiceError } from "../src/platform/errors.ts";

const samples = [
  { actions: { workspace_or_org: ["user_login", "file_uploaded"] } },
  { schemas: [{ type: "user", user: { id: "string", email: "string" } }] },
  {
    issuer: "https://slack.com",
    authorization_endpoint: "https://slack.com/openid/connect/authorize",
    token_endpoint: "https://slack.com/api/openid.connect.token",
    userinfo_endpoint: "https://slack.com/api/openid.connect.userInfo",
    jwks_uri: "https://slack.com/openid/connect/keys",
    scopes_supported: ["openid"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
  },
  { keys: [{ kty: "RSA", kid: "public-key-1", alg: "RS256", e: "AQAB", n: "a".repeat(342) }] },
];
const paths = ["/actions", "/schemas", "/.well-known/openid-configuration", "/openid/connect/keys"];
for (const [index, op] of slackPublicOperations.entries()) {
  test(`${op.name} is anonymous, fixed and projects public metadata`, async () => {
    assert.equal(op.requirements?.connection, false);
    assert.deepEqual(op.requirements?.authentication, ["none"]);
    assert.equal(op.input.safeParse({ token: "secret" }).success, false);
    assert.equal(op.options.safeParse({ host: "https://evil.invalid" }).success, false);
    let calls = 0;
    const result = await op.run({
      input: {},
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          assert.equal(request.method, "GET");
          assert.equal(
            request.host,
            index < 2 ? "https://api.slack.com/audit/v1" : "https://slack.com",
          );
          assert.equal(request.path, paths[index]);
          assert.equal(request.credentials, "omit");
          const value =
            index === 3
              ? {
                  keys: [
                    {
                      ...(samples[3] as { keys: object[] }).keys[0],
                      d: "private",
                      x5u: "https://evil.invalid",
                    },
                  ],
                }
              : { ...samples[index], access_token: "secret" };
          return { status: 200, headers: [], body: Readable.from([JSON.stringify(value)]) };
        },
      },
    });
    assert.deepEqual(result, samples[index]);
    assert.equal(calls, 1);
  });
}
test("public metadata rejects credential envelopes and reports rate limits without replay", async () => {
  for (const [status, body, code] of [
    [200, { access_token: "secret" }, "slack-invalid-response"],
    [429, "secret", "slack-rate-limited"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      slackPublicOperations[0].run({
        input: {},
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return {
              status,
              headers: [["retry-after", "7"]],
              body: Readable.from([JSON.stringify(body)]),
            };
          },
        },
      }),
      (error: unknown) =>
        error instanceof ServiceError &&
        error.code === code &&
        (status !== 429 || error.retryAfterSeconds === 7),
    );
    assert.equal(calls, 1);
  }
});
