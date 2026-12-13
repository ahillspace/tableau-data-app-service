import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadBootstrap, parseBootstrap } from "../src/platform/bootstrap.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import { loadSettings, resolveInstallation } from "../src/platform/settings.ts";

const goodKey = randomBytes(32).toString("base64");
const goodEnv = {
  DATABASE_URL: "postgresql://u:p@db.example:5432/x",
  SEALING_KEYS: JSON.stringify({ current: "k1", keys: { k1: goodKey } }),
  PUBLIC_ORIGIN: "https://service.example",
  BOOTSTRAP: "/etc/tdas/bootstrap.json",
};

function failure(fn: () => unknown): ServiceError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ServiceError);
    return error;
  }
  assert.fail("expected a failure");
}

test("V1: settings load with defaults", () => {
  const settings = loadSettings(goodEnv);
  assert.equal(settings.publicOrigin, "https://service.example");
  assert.equal(settings.signInLimitSeconds, undefined);
  assert.deepEqual(resolveInstallation(settings, {}), {
    publicOrigin: "https://service.example",
    signInLimitSeconds: 7 * 86400,
  });
  assert.equal(
    resolveInstallation(
      { publicOrigin: undefined, signInLimitSeconds: undefined },
      { publicOrigin: "https://b.example", signInLimit: 60 },
    ).signInLimitSeconds,
    60,
  );
  const mismatch = failure(() =>
    resolveInstallation(settings, { publicOrigin: "https://other.example" }),
  );
  assert.deepEqual(mismatch.fields, [
    { path: "PUBLIC_ORIGIN", rule: "matches-bootstrap.publicOrigin" },
  ]);
  const missing = failure(() =>
    resolveInstallation({ publicOrigin: undefined, signInLimitSeconds: undefined }, {}),
  );
  assert.deepEqual(missing.fields, [{ path: "PUBLIC_ORIGIN", rule: "required" }]);
  assert.equal(settings.jobInputCap, 100 * 1024 * 1024);
  assert.equal(settings.redisUrl, undefined);
  assert.equal(settings.sealingKeys.current, "k1");
});

test("V1: every failing setting is listed with its rule and no secret value", () => {
  const secretKey = "c2VjcmV0LXZhbHVlLXRoYXQtaXMtbm90LTMyLWJ5dGVz";
  const error = failure(() =>
    loadSettings({
      DATABASE_URL: "mysql://user:hunter2-password@db/x",
      SEALING_KEYS: JSON.stringify({ current: "k1", keys: { k1: secretKey } }),
      PUBLIC_ORIGIN: "http://service.example/path",
      PORT: "99999",
      JOB_INPUT_CAP: "-1",
      REDIS_URL: "http://nope",
    }),
  );
  const fields = Object.fromEntries((error.fields ?? []).map((f) => [f.path, f.rule]));
  assert.equal(fields.DATABASE_URL, "postgres-url");
  assert.equal(fields["SEALING_KEYS.k1"], "key:base64-256-bit");
  assert.equal(fields.PUBLIC_ORIGIN, "https-origin");
  assert.equal(fields.BOOTSTRAP, "required");
  assert.equal(fields.PORT, "port");
  assert.equal(fields.JOB_INPUT_CAP, "bytes");
  assert.equal(fields.REDIS_URL, "redis-url");
  const text = JSON.stringify(error.toBody()) + error.message;
  assert.ok(!text.includes("hunter2"));
  assert.ok(!text.includes(secretKey));
});

test("V1: malformed database and Redis URLs report all setting failures", () => {
  for (const [databaseUrl, redisUrl] of [
    ["postgres://user:private-db@db.example:bad/main", "redis://:private-cache@cache.example:bad"],
    ["postgresql://db.example:65536/main", "rediss://cache.example:65536"],
    ["postgres://[invalid/main", "redis://[invalid"],
    ["postgres:database", "redis:cache"],
  ]) {
    const error = failure(() =>
      loadSettings({ ...goodEnv, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl, PORT: "bad" }),
    );
    assert.equal(error.code, "invalid-settings");
    assert.deepEqual(error.fields, [
      { path: "DATABASE_URL", rule: "postgres-url" },
      { path: "REDIS_URL", rule: "redis-url" },
      { path: "PORT", rule: "port" },
    ]);
    assert.ok(!JSON.stringify(error.toBody()).includes("private-"));
  }
  for (const databaseUrl of [
    "postgres://db.example/main",
    "postgresql://u:p@db.example:5432/main?application_name=tdas",
    "postgresql://u:p@[::1]:5432/main",
  ])
    for (const redisUrl of [
      "redis://cache.example",
      "rediss://u:p@cache.example:6380/0",
      "redis://[::1]:6379",
    ])
      assert.equal(
        loadSettings({ ...goodEnv, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl }).redisUrl,
        redisUrl,
      );
});

test("V1: bootstrap validation lists every failing field", () => {
  const error = failure(() =>
    parseBootstrap({
      deployments: [
        { id: "cloud-west", kind: "tableau-server", podOrigin: "http://pod", clientId: "c" },
        {
          id: "cloud-west",
          kind: "tableau-cloud",
          podOrigin: "https://pod.online.tableau.com",
        },
      ],
      firstSite: { deploymentId: "nope", contentUrl: "bad site!" },
      firstOperator: { deploymentId: "cloud-west", siteContentUrl: "s", username: "" },
      extra: true,
    }),
  );
  const paths = (error.fields ?? []).map((f) => `${f.path}=${f.rule}`);
  for (const expected of [
    "bootstrap.deployments.0.kind=one-of:tableau-cloud",
    "bootstrap.deployments.0.podOrigin=https-origin",
    "bootstrap.deployments.0=unknown-field:clientId",
    "bootstrap.firstSite.contentUrl=site-content-url",
    "bootstrap.firstOperator.username=required",
  ])
    assert.ok(paths.includes(expected), `${expected} in ${paths.join(", ")}`);
  assert.ok(
    paths.some((p) => p.startsWith("bootstrap=unknown-field:extra")),
    paths.join(", "),
  );
});

test("V1: bootstrap cross-field rules report after shape passes", () => {
  const error = failure(() =>
    parseBootstrap({
      deployments: [
        {
          id: "a",
          kind: "tableau-cloud",
          podOrigin: "https://pod.online.tableau.com",
        },
        {
          id: "a",
          kind: "tableau-cloud",
          podOrigin: "https://pod.online.tableau.com",
        },
      ],
      firstSite: { deploymentId: "b", contentUrl: "s" },
      firstOperator: { deploymentId: "a", siteContentUrl: "s", username: "u" },
    }),
  );
  const paths = (error.fields ?? []).map((f) => `${f.path}=${f.rule}`);
  assert.deepEqual(paths.sort(), [
    "bootstrap.deployments.1.id=unique",
    "bootstrap.firstSite.deploymentId=known-deployment",
  ]);
});

test("V26: the log redacts secret keys and protected values wherever they appear", () => {
  const lines: string[] = [];
  const log = new Log((line) => lines.push(line));
  const secret = "xoxb-very-secret-token-value";
  log.protect(secret);
  log.info("calling provider", {
    authorization: `Bearer ${secret}`,
    clientSecret: "abc123456",
    nested: { refresh_token: "r-123456", note: `token is ${secret}` },
    url: `https://x.example/?t=${encodeURIComponent(secret)}`,
    error: new Error(`failed with ${secret}`),
  });
  const out = lines.join("\n");
  assert.ok(!out.includes(secret));
  assert.ok(!out.includes("abc123456"));
  assert.ok(!out.includes("r-123456"));
  assert.ok(out.includes("calling provider"));
});

test("finished Job records must outlive their promised results", () => {
  for (const record of ["60", "120"]) {
    const error = failure(() =>
      loadSettings({ ...goodEnv, JOB_RESULT_RETENTION: "120", JOB_RECORD_RETENTION: record }),
    );
    assert.deepEqual(error.fields, [
      { path: "JOB_RECORD_RETENTION", rule: "longer-than-result-retention" },
    ]);
  }
  const settings = loadSettings({
    ...goodEnv,
    JOB_RESULT_RETENTION: "120",
    JOB_RECORD_RETENTION: "121",
  });
  assert.equal(settings.jobRecordRetentionSeconds, 121);
});

test("retention errors are reported alongside unrelated invalid settings", () => {
  const error = failure(() =>
    loadSettings({
      ...goodEnv,
      DATABASE_URL: "invalid",
      JOB_RESULT_RETENTION: "120",
      JOB_RECORD_RETENTION: "60",
    }),
  );
  assert.deepEqual(error.fields, [
    { path: "DATABASE_URL", rule: "postgres-url" },
    { path: "JOB_RECORD_RETENTION", rule: "longer-than-result-retention" },
  ]);
});

test("V1: certificate diagnostics accompany independent invalid settings", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tdas-settings-ca-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const missing = join(directory, "missing-private-ca.pem");
  const invalid = join(directory, "invalid-private-ca.pem");
  const valid = join(directory, "valid-ca.pem");
  const pem = "-----BEGIN CERTIFICATE-----\nsynthetic-test-certificate\n-----END CERTIFICATE-----";
  writeFileSync(invalid, "not-a-certificate");
  writeFileSync(valid, pem);
  for (const [value, rule] of [
    [missing, "readable-file-or-pem"],
    [invalid, "pem-certificate"],
  ] as const) {
    const error = failure(() => loadSettings({ ...goodEnv, PORT: "bad", DATABASE_CA_CERT: value }));
    assert.deepEqual(error.fields, [
      { path: "PORT", rule: "port" },
      { path: "DATABASE_CA_CERT", rule },
    ]);
    assert.ok(!JSON.stringify(error.toBody()).includes(value));
  }
  for (const value of [pem, valid]) {
    assert.equal(loadSettings({ ...goodEnv, DATABASE_CA_CERT: value }).databaseTls.ca, pem);
    assert.deepEqual(
      failure(() => loadSettings({ ...goodEnv, DATABASE_CA_CERT: value, PORT: "bad" })).fields,
      [{ path: "PORT", rule: "port" }],
    );
  }
});

test("DATABASE_TLS_SERVER_NAME names the host the pinned certificate was issued to", () => {
  assert.deepEqual(loadSettings(goodEnv).databaseTls, { ca: undefined, serverName: undefined });
  assert.equal(
    loadSettings({ ...goodEnv, DATABASE_TLS_SERVER_NAME: "db-1.internal.example" }).databaseTls
      .serverName,
    "db-1.internal.example",
  );
  assert.equal(
    loadSettings({ ...goodEnv, DATABASE_TLS_SERVER_NAME: "10.0.60.241" }).databaseTls.serverName,
    "10.0.60.241",
  );
  for (const value of ["https://db.example", "db example", "db..example", "-db.example", "*.x"]) {
    const error = failure(() => loadSettings({ ...goodEnv, DATABASE_TLS_SERVER_NAME: value }));
    assert.deepEqual(error.fields, [{ path: "DATABASE_TLS_SERVER_NAME", rule: "host-name" }]);
    assert.ok(!JSON.stringify(error.fields).includes(value));
  }
});

test("DATABASE_SCHEMA names one lowercase schema for the service's tables", () => {
  assert.equal(loadSettings(goodEnv).databaseSchema, undefined);
  assert.equal(loadSettings({ ...goodEnv, DATABASE_SCHEMA: "tdas" }).databaseSchema, "tdas");
  assert.equal(loadSettings({ ...goodEnv, DATABASE_SCHEMA: "_svc_2" }).databaseSchema, "_svc_2");
  for (const value of [
    "Tdas",
    "tdas-west",
    "tdas,public",
    '"tdas"',
    "1tdas",
    "pg_tdas",
    "a".repeat(64),
  ]) {
    const error = failure(() => loadSettings({ ...goodEnv, DATABASE_SCHEMA: value }));
    assert.deepEqual(error.fields, [{ path: "DATABASE_SCHEMA", rule: "schema-name" }]);
  }
});

const minimalBootstrap = {
  deployments: [
    { id: "cloud-west", kind: "tableau-cloud", podOrigin: "https://pod.online.tableau.com" },
  ],
  firstSite: { deploymentId: "cloud-west", contentUrl: "example-site" },
  firstOperator: {
    deploymentId: "cloud-west",
    siteContentUrl: "example-site",
    username: "operator@example.com",
  },
};

test("V1: bootstrap distinguishes missing fields from supplied wrong types", () => {
  const error = failure(() =>
    parseBootstrap({
      ...minimalBootstrap,
      deployments: [{ ...minimalBootstrap.deployments[0], podOrigin: 123456789 }],
      signInLimit: "private-limit",
    }),
  );
  assert.deepEqual(error.fields, [
    { path: "bootstrap.deployments.0.podOrigin", rule: "type:string" },
    { path: "bootstrap.signInLimit", rule: "type:number" },
  ]);
  assert.ok(!JSON.stringify(error.toBody()).includes("123456789"));
  assert.ok(!JSON.stringify(error.toBody()).includes("private-limit"));
  const { podOrigin: _origin, ...deployment } = minimalBootstrap.deployments[0]!;
  assert.deepEqual(
    failure(() => parseBootstrap({ ...minimalBootstrap, deployments: [deployment] })).fields,
    [{ path: "bootstrap.deployments.0.podOrigin", rule: "required" }],
  );
  assert.deepEqual(
    failure(() => parseBootstrap({ ...minimalBootstrap, deployments: null })).fields,
    [{ path: "bootstrap.deployments", rule: "type:array" }],
  );
  assert.equal(parseBootstrap({ ...minimalBootstrap, signInLimit: 600 }).signInLimit, 600);
});

test("BOOTSTRAP is read from a file path or given inline as JSON", () => {
  const path = join(mkdtempSync(join(tmpdir(), "tdas-bootstrap-")), "bootstrap.json");
  writeFileSync(path, JSON.stringify(minimalBootstrap));
  assert.equal(loadBootstrap(path).firstSite.contentUrl, "example-site");
  assert.equal(
    loadBootstrap(`  ${JSON.stringify(minimalBootstrap, null, 2)}\n`).firstSite.contentUrl,
    "example-site",
  );
  assert.equal(
    loadSettings({ ...goodEnv, BOOTSTRAP: JSON.stringify(minimalBootstrap) }).bootstrap.startsWith(
      "{",
    ),
    true,
  );
  assert.deepEqual(failure(() => loadBootstrap(join(path, "missing"))).fields, [
    { path: "BOOTSTRAP", rule: "readable-file" },
  ]);
  assert.deepEqual(failure(() => loadBootstrap('{"deployments": [')).fields, [
    { path: "bootstrap", rule: "json" },
  ]);
  const invalid = failure(() => loadBootstrap(JSON.stringify({ ...minimalBootstrap, extra: 1 })));
  assert.ok((invalid.fields ?? []).some((f) => f.rule === "unknown-field:extra"));
});
