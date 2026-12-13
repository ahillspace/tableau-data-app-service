import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { caCert } from "./support/db.ts";

const run = promisify(execFile);

async function fixtureProcess(source: string) {
  const admin = new pg.Client({
    connectionString: process.env.TDAS_TEST_PG,
    ssl: { ca: caCert() },
  });
  await admin.connect();
  try {
    const result = await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import pg from 'pg';
      const query = pg.Client.prototype.query;
      pg.Client.prototype.query = function (...args) {
        const match = typeof args[0] === 'string' && /^create database (t_[a-f0-9]+)$/.exec(args[0]);
        if (match) console.log('fixture-database:' + match[1]);
        return query.apply(this, args);
      };
      ${source}
    `,
      ],
      { timeout: 8000 },
    );
    assert.equal(result.stderr, "");
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines.pop(), "expected failure");
    const names = lines.map((line) => {
      assert.match(line, /^fixture-database:t_[a-f0-9]+$/);
      return line.slice("fixture-database:".length);
    });
    assert.ok(names.length > 0);
    const retained = await admin.query(
      "select datname from pg_database where datname = any($1::text[])",
      [names],
    );
    assert.deepEqual(retained.rows, [], "failed fixture removes its own database");
  } finally {
    await admin.end();
  }
}

const imports = `
  import assert from 'node:assert/strict';
  import { intakeFixture } from './test/support/intake.ts';
  import { TableauStandIn } from './test/support/tableau.ts';
`;

test("HTTP fixture releases listeners and pools when initial sign-in fails", async () => {
  await fixtureProcess(`${imports}
    TableauStandIn.prototype.authorize = () => { throw new Error('sign-in failed'); };
    await assert.rejects(intakeFixture(), /sign-in failed/);
    console.log('expected failure');
  `);
});

test("failed extra HTTP replica releases its independent pool", async () => {
  await fixtureProcess(`${imports}
    const fixture = await intakeFixture();
    try {
      Object.defineProperty(TableauStandIn.prototype, 'metadata', {
        get() { throw new Error('replica failed'); }
      });
      await assert.rejects(fixture.replica(), /replica failed/);
    } finally { await fixture.close(); }
    console.log('expected failure');
  `);
});

const providerImports = `
  import assert from 'node:assert/strict';
  import { Server } from 'node:http';
  import { intakeHarness, IntakeProvider } from './test/support/intake-providers.ts';
  import { TableauStandIn } from './test/support/tableau.ts';
  const provider = await new IntakeProvider().start();
`;

test("provider harness releases partial setup when initial sign-in fails", async () => {
  await fixtureProcess(`${providerImports}
    try {
      TableauStandIn.prototype.authorize = () => { throw new Error('sign-in failed'); };
      await assert.rejects(intakeHarness(provider), /sign-in failed/);
    } finally { await provider.close(); }
    console.log('expected failure');
  `);
});

test("failed extra provider replica releases its event service and pool", async () => {
  await fixtureProcess(`${providerImports}
    try {
      const fixture = await intakeHarness(provider, true);
      try {
        Server.prototype.listen = () => { throw new Error('replica failed'); };
        await assert.rejects(fixture.replica(), /replica failed/);
      } finally { await fixture.close(); }
    } finally { await provider.close(); }
    console.log('expected failure');
  `);
});

test("provider harness completes teardown after an API close failure", async () => {
  await fixtureProcess(`${providerImports}
    try {
      const fixture = await intakeHarness(provider, true);
      await fixture.replica();
      const close = fixture.api.close.bind(fixture.api);
      fixture.api.close = async () => { await close(); throw new Error('teardown failed'); };
      await assert.rejects(fixture.close(), /teardown failed/);
      await fixture.close();
    } finally { await provider.close(); }
    console.log('expected failure');
  `);
});
