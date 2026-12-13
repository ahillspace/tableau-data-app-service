import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { caCert } from "./support/db.ts";

const run = promisify(execFile);

async function failedCaller(file: string, fault: string, pattern: string, passes = 0) {
  const hook = `
    import pg from ${JSON.stringify(import.meta.resolve("pg"))};
    import { TableauStandIn } from ${JSON.stringify(import.meta.resolve("./support/tableau.ts"))};
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (...args) {
      const match = typeof args[0] === 'string' && /^create database (t_[a-f0-9]+)$/.exec(args[0]);
      if (match) console.log('fixture-database:' + match[1]);
      return query.apply(this, args);
    };
    ${fault}
  `;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  let output = "";
  try {
    await run(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(hook)}`,
        "--test",
        "--test-reporter=tap",
        "--test-name-pattern",
        pattern,
        `test/${file}.test.ts`,
      ],
      { timeout: 8000, env },
    );
    assert.fail("injected fixture failure must fail the child test");
  } catch (error) {
    const result = error as Error & { code: number; stdout: string; stderr: string };
    assert.equal(result.code, 1, result.message);
    assert.equal(result.stderr, "");
    output = result.stdout;
  }
  assert.match(output, /caller setup failed/);
  assert.doesNotMatch(output, /Cannot read properties of undefined/);
  assert.ok(output.split("\n").includes(`# pass ${passes}`), output);
  const names = [...output.matchAll(/fixture-database:(t_[a-f0-9]+)/g)].map((m) => m[1]);
  assert.ok(names.length > 0);
  const admin = new pg.Client({
    connectionString: process.env.TDAS_TEST_PG,
    ssl: { ca: caCert() },
  });
  try {
    await admin.connect();
    const retained = await admin.query(
      "select datname from pg_database where datname = any($1::text[])",
      [names],
    );
    assert.deepEqual(retained.rows, [], "caller removes every acquired database");
  } finally {
    await admin.end();
  }
}

const metadataFailure = `
  const metadata = Object.getOwnPropertyDescriptor(TableauStandIn.prototype, 'metadata').get;
  let first = true;
  Object.defineProperty(TableauStandIn.prototype, 'metadata', {
    get() { if (first) { first = false; throw new Error('caller setup failed'); } return metadata.call(this); }
  });
`;

test("drain caller closes its outer provider after fixture sign-in fails", async () => {
  await failedCaller(
    "api-drain",
    `TableauStandIn.prototype.authorize = () => { throw new Error('caller setup failed'); };`,
    "API shutdown",
  );
});

test("intake caller releases its database and listener after identity setup fails", async () => {
  await failedCaller("intake", metadataFailure, "operator intake");
});

test("HTTP caller recovers on the next case after initial identity setup fails", async () => {
  await failedCaller(
    "http",
    metadataFailure,
    "V3 the service publishes|sign-in cookies use the identity binding",
    1,
  );
});
