import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { binary, makeCertificates } from "./support/postgres.ts";

async function runFixture(source: string, root: string, env = process.env) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, root], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (output.includes("fixture-done\n")) {
      clearTimeout(timeout);
      timeout = setTimeout(() => child.kill("SIGKILL"), 1500);
    }
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  try {
    return await new Promise<{ code: number | null; signal: string | null; output: string }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal, output }));
      },
    );
  } finally {
    clearTimeout(timeout);
  }
}

/** Only recover a server in this test's private directory if its lifecycle assertion fails. */
function cleanup(root: string) {
  const fixtures = readdirSync(root).filter((name) => name.startsWith("tdas-test-"));
  for (const directory of [root, ...fixtures.map((name) => join(root, name))]) {
    if (existsSync(join(directory, "pg", "postmaster.pid")))
      execFileSync(
        binary("pg_ctl"),
        ["-D", join(directory, "pg"), "stop", "-m", "immediate", "-w"],
        {
          stdio: "ignore",
        },
      );
  }
  rmSync(root, { recursive: true, force: true });
}

test("successful Postgres shutdown lets its worker exit without a five-second timer", async () => {
  const root = mkdtempSync(join(tmpdir(), "tdas-stop-fixture-"));
  try {
    makeCertificates(root, "localhost", "DNS:localhost,IP:127.0.0.1");
    const result = await runFixture(
      `import { startPostgres, stopPostgres } from './test/support/postgres.ts';
       const server = await startPostgres(process.argv[1], process.argv[1]);
       await stopPostgres(server);
       console.log('fixture-done');`,
      root,
    );
    assert.match(result.output, /fixture-done/);
    assert.equal(result.signal, null, result.output);
    assert.equal(result.code, 0, result.output);
    assert.equal(existsSync(join(root, "pg", "postmaster.pid")), false);
  } finally {
    cleanup(root);
  }
});

function postgresOnlyPath(root: string, omitReady = false): string {
  const directory = join(root, "bin");
  mkdirSync(directory);
  for (const name of ["initdb", "postgres", ...(omitReady ? [] : ["pg_isready"])]) {
    const path = execFileSync("which", [binary(name)], { encoding: "utf8" }).trim();
    symlinkSync(path, join(directory, name));
  }
  for (const name of ["openssl", "chmod"]) {
    const path = execFileSync("which", [name], { encoding: "utf8" }).trim();
    symlinkSync(path, join(directory, name));
  }
  return directory;
}

test("failed global setup without Redis rolls back its PostgreSQL and private directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "tf-"));
  try {
    const result = await runFixture(
      `import assert from 'node:assert/strict';
       import { readdirSync } from 'node:fs';
       import { globalSetup, globalTeardown } from './test/support/global.ts';
       try {
         await assert.rejects(globalSetup(), /Tests need redis-server/);
         assert.deepEqual(readdirSync(process.argv[1]).filter(name => name.startsWith('tdas-test-')), []);
         console.log('fixture-done');
       } finally { await globalTeardown(); }`,
      root,
      {
        ...process.env,
        PATH: postgresOnlyPath(root),
        TMPDIR: root,
        TDAS_TEST_INITDB: "",
        TDAS_TEST_POSTGRES: "",
        TDAS_TEST_PG_ISREADY: "",
        TDAS_TEST_REDIS_SERVER: "",
      },
    );
    assert.equal(result.signal, null, result.output);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /fixture-done/);
  } finally {
    cleanup(root);
  }
});

test("startup failure before a PostgreSQL handle returns stops its private child", async () => {
  const root = mkdtempSync(join(tmpdir(), "tp-"));
  try {
    makeCertificates(root, "localhost", "DNS:localhost,IP:127.0.0.1");
    const result = await runFixture(
      `import assert from 'node:assert/strict';
       import { existsSync } from 'node:fs';
       import { join } from 'node:path';
       import { startPostgres } from './test/support/postgres.ts';
       await assert.rejects(startPostgres(process.argv[1], process.argv[1]), /Tests need pg_isready/);
       await new Promise(resolve => setTimeout(resolve, 300));
       assert.equal(existsSync(join(process.argv[1], 'pg', 'postmaster.pid')), false);
       console.log('fixture-done');`,
      root,
      {
        ...process.env,
        PATH: postgresOnlyPath(root, true),
        TDAS_TEST_INITDB: "",
        TDAS_TEST_POSTGRES: "",
        TDAS_TEST_PG_ISREADY: "",
      },
    );
    assert.equal(result.signal, null, result.output);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /fixture-done/);
  } finally {
    cleanup(root);
  }
});

test("an already exited Redis child can be stopped without retaining a worker", async () => {
  const root = mkdtempSync(join(tmpdir(), "te-"));
  try {
    const result = await runFixture(
      `import assert from 'node:assert/strict';
       import { spawn } from 'node:child_process';
       import { once } from 'node:events';
       import { existsSync } from 'node:fs';
       import { join } from 'node:path';
       import { binary, waitFor, stopProcess } from './test/support/postgres.ts';
       const socket = join(process.argv[1], 'redis.sock');
       const redis = spawn(binary('redis-server'), ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no'], {stdio: 'ignore'});
       try {
         await waitFor(redis, () => existsSync(socket), 'Redis');
         const exited = once(redis, 'exit');
         redis.kill('SIGKILL');
         await exited;
         assert.equal(redis.signalCode, 'SIGKILL');
         await stopProcess(redis);
         console.log('fixture-done');
       } finally { await stopProcess(redis); }`,
      root,
    );
    assert.equal(result.signal, null, result.output);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /fixture-done/);
  } finally {
    cleanup(root);
  }
});
