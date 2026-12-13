import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);

async function suppliedLifecycle(fault: "setup" | "teardown") {
  const hook = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { after } from 'node:test';
    import pg from ${JSON.stringify(import.meta.resolve("pg"))};
    const spawn = childProcess.spawn;
    const remove = fs.rm;
    let server;
    let root;
    childProcess.spawn = function (...args) {
      const child = spawn.apply(this, args);
      if (String(args[0]).endsWith('/postgres')) {
        server = child;
        child.once('exit', () => console.log('supplied-server-stopped'));
      }
      return child;
    };
    const mkdtemp = fs.mkdtemp;
    fs.mkdtemp = async (...args) => {
      const value = await mkdtemp(...args);
      if (value.includes('tdas-storage-supplied-')) root = value;
      return value;
    };
    fs.rm = async function (path, ...args) {
      if (path === root) {
        assert.ok(server.exitCode !== null || server.signalCode !== null, 'stop server before removing its directory');
        console.log('supplied-directory-removed');
      }
      return remove.call(this, path, ...args);
    };
    syncBuiltinESMExports();
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (...args) {
      const statement = args[0];
      if (${JSON.stringify(fault)} === 'setup' && typeof statement === 'string' && /^create database t_/.test(statement))
        return Promise.reject(new Error('core setup failed'));
      const result = query.apply(this, args);
      if (${JSON.stringify(fault)} === 'teardown' && typeof statement === 'string' && /^drop database "t_/.test(statement))
        return result.then(() => { throw new Error('core teardown failed'); });
      return result;
    };
    after(async () => {
      if (!server || !root) return;
      const retained = server.exitCode === null && server.signalCode === null;
      if (retained) {
        const exited = new Promise(resolve => server.once('exit', resolve));
        server.kill('SIGINT');
        await exited;
        await remove(root, { recursive: true, force: true });
      }
      assert.equal(retained, false, 'fixture must stop its dedicated server');
    });
  `;
  const env = { ...process.env };
  env.GRAPHILE_ENV ??= "production";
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
        "test/storage-supplied.test.ts",
      ],
      { timeout: 60000, env },
    );
    assert.fail("injected core failure must fail the child test");
  } catch (error) {
    const result = error as Error & { code: number; stdout: string; stderr: string };
    assert.equal(result.code, 1, result.message);
    assert.equal(result.stderr, "");
    output = result.stdout;
  }
  assert.match(output, new RegExp(`core ${fault} failed`));
  assert.doesNotMatch(output, /fixture must stop its dedicated server/);
  assert.match(output, /supplied-server-stopped[\s\S]*supplied-directory-removed/);
}

test("supplied Storage releases its dedicated server when core setup fails", async () => {
  await suppliedLifecycle("setup");
});

test("supplied Storage stops its dedicated server after core teardown rejects", async () => {
  await suppliedLifecycle("teardown");
});
