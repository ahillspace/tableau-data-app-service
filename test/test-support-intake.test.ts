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

async function startupProcess(source: string) {
  const result = await run(process.execPath, ["--input-type=module", "-e", source], {
    timeout: 8000,
  });
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim(), "expected failure");
}

const startupImports = `
  import assert from 'node:assert/strict';
  import fs from 'node:fs';
  import childProcess from 'node:child_process';
  import { Server } from 'node:net';
  import { syncBuiltinESMExports } from 'node:module';
  import { IntakeProvider } from './test/support/intake-providers.ts';
  import { standIn } from './test/support/https.ts';
  const roots = [];
  process.once('exit', () => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
  const mkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = (...args) => { const root = mkdtemp(...args); roots.push(root); return root; };
  syncBuiltinESMExports();
`;

test("provider startup removes its private directory when certificate generation fails", async () => {
  await startupProcess(`${startupImports}
    const exec = childProcess.execFileSync;
    const failure = new Error('certificate startup failed');
    childProcess.execFileSync = () => { throw failure; };
    syncBuiltinESMExports();
    const provider = new IntakeProvider();
    await assert.rejects(provider.start(), error => error === failure);
    assert.equal(roots.length, 1);
    assert.equal(fs.existsSync(roots[0]), false);
    childProcess.execFileSync = exec;
    syncBuiltinESMExports();
    await provider.start();
    await provider.close();
    assert.ok(roots.every(root => !fs.existsSync(root)));
    console.log('expected failure');
  `);
});

test("both HTTPS helpers reject asynchronous listener startup errors and release resources", async () => {
  await startupProcess(`${startupImports}
    const listen = Server.prototype.listen;
    const failure = new Error('listener startup failed');
    Server.prototype.listen = function () { queueMicrotask(() => this.emit('error', failure)); return this; };
    await assert.rejects(standIn(() => {}), error => error === failure);
    await assert.rejects(new IntakeProvider().start(), error => error === failure);
    assert.equal(roots.length, 1);
    assert.equal(fs.existsSync(roots[0]), false);
    Server.prototype.listen = listen;
    const provider = await new IntakeProvider().start();
    await provider.close();
    const server = await standIn(() => {});
    await server.close();
    console.log('expected failure');
  `);
});

test("HTTP fixture releases its database when Tableau listener startup rejects", async () => {
  await fixtureProcess(`${imports}
    const { Server } = await import('node:net');
    const failure = new Error('listener startup failed');
    Server.prototype.listen = function () { queueMicrotask(() => this.emit('error', failure)); return this; };
    await assert.rejects(intakeFixture(), error => error === failure);
    console.log('expected failure');
  `);
});
