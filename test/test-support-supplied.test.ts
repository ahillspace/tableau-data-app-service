import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { binary } from "./support/postgres.ts";

const run = promisify(execFile);

async function suppliedLifecycle(fault: "setup" | "teardown", removalFails = false) {
  const directory = await mkdtemp(join(tmpdir(), "supplied-observer-"));
  try {
    const { stdout } = await run("which", [binary("postgres")]);
    const executable = fault === "setup" ? "postgres" : "database-server";
    await symlink(await realpath(stdout.trim()), join(directory, executable));
    const command = fault === "setup" ? executable : join(directory, executable);
    const hook = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import fs from 'node:fs/promises';
    import { existsSync } from 'node:fs';
    import { join } from 'node:path';
    import { stopProcess } from ${JSON.stringify(import.meta.resolve("./support/postgres.ts"))};
    import { syncBuiltinESMExports } from 'node:module';
    import { after } from 'node:test';
    import pg from ${JSON.stringify(import.meta.resolve("pg"))};
    const spawn = childProcess.spawn;
    const remove = fs.rm;
    let server;
    let root;
    childProcess.spawn = function (...args) {
      const child = spawn.apply(this, args);
      const options = args[1];
      if (root && Array.isArray(options) && options.includes('-D') && options[options.indexOf('-D') + 1] === join(root, 'pg')) {
        console.log('supplied-command:' + args[0]);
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
      if (path !== root) return remove.call(this, path, ...args);
      assert.ok(server, 'observe the dedicated server before removing its directory');
      assert.ok(server.exitCode !== null || server.signalCode !== null, 'stop server before removing its directory');
      if (${removalFails}) throw new Error('directory removal failed');
      await remove.call(this, path, ...args);
      assert.equal(existsSync(root), false, 'complete directory removal');
      console.log('supplied-directory-removed');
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
      try {
        assert.ok(root && server, 'observe the dedicated fixture');
        assert.ok(server.exitCode !== null || server.signalCode !== null, 'fixture must stop its dedicated server');
        assert.equal(existsSync(root), false, 'fixture must remove its directory');
      } finally {
        await stopProcess(server);
        if (root) {
          assert.equal(existsSync(join(root, 'pg', 'postmaster.pid')), false, 'stop PostgreSQL before rescue removal');
          await remove(root, { recursive: true, force: true });
        }
      }
    });
  `;
    const env = { ...process.env };
    env.GRAPHILE_ENV ??= "production";
    env.PATH = `${directory}${delimiter}${env.PATH ?? ""}`;
    env.TDAS_TEST_POSTGRES = command;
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
    const diagnostics = output.split("\n").filter((line) => line.startsWith("# supplied-"));
    assert.deepEqual(
      diagnostics,
      [
        `# supplied-command:${command}`,
        "# supplied-server-stopped",
        "# supplied-directory-removed",
      ],
      "completed cleanup diagnostics",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("supplied Storage releases its dedicated server when core setup fails", async () => {
  await suppliedLifecycle("setup");
});

test("supplied Storage stops its dedicated server after core teardown rejects", async () => {
  await suppliedLifecycle("teardown");
});

test("supplied Storage observer rejects failed removal even when the stack contains its source", async () => {
  await assert.rejects(suppliedLifecycle("setup", true), /completed cleanup diagnostics/);
});
