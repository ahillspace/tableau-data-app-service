import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";

async function assertProcessExit(mode: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [new URL("./fixtures/unresponsive-job.ts", import.meta.url).pathname],
    { env: { ...process.env, TDAS_JOB_FIXTURE_MODE: mode }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const result = await new Promise<{ code: number | null; signal: string | null }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      },
    );
    assert.deepEqual(result, { code: 1, signal: null }, output);
    assert.match(output, /handler-started/);
    assert.match(output, /sibling-started/);
    assert.match(output, /handler-aborted/);
    assert.match(
      output,
      mode === "renewal-failure"
        ? /lease renewal failed; worker terminating/
        : /job handler did not settle after abort; worker terminating/,
    );
    assert.doesNotMatch(output, /job finished/);
  } finally {
    clearTimeout(timeout);
    child.kill("SIGKILL");
  }
}

test("an unresponsive aborted handler fail-stops its process and live siblings", async () => {
  await assertProcessExit("deadline");
});
test("unconfirmed lease renewal fail-stops the worker before further dispatch", async () => {
  await assertProcessExit("renewal-failure");
});
