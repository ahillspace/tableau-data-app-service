import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
  if (existsSync(join(root, "pg", "postmaster.pid")))
    execFileSync(binary("pg_ctl"), ["-D", join(root, "pg"), "stop", "-m", "immediate", "-w"], {
      stdio: "ignore",
    });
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
