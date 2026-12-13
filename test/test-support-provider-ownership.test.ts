import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const cases = [
  ["oauth-token-outcomes", "OAuth callback records and reports drop"],
  ["credential-failures", "shared client_credentials configured rejected exchange"],
  ["intake-corrections", "R1 disable and disabled secret writes"],
  ["machine-authorization", "none machine authorization survives rotation"],
  ["authority-snapshots", "OAuth callback pairs client_secret_post application authority"],
] as const;

for (const [file, name] of cases) {
  for (const failure of ["setup", "teardown"] as const) {
    test(`${file} closes its provider after harness ${failure} failure`, async () => {
      const root = await mkdtemp(join(tmpdir(), "intake-owner-"));
      try {
        const injection = `
          import { IntakeProvider } from ${JSON.stringify(new URL("./support/intake-providers.ts", import.meta.url).href)};
          import { TableauStandIn } from ${JSON.stringify(new URL("./support/tableau.ts", import.meta.url).href)};
          const start = IntakeProvider.prototype.start;
          IntakeProvider.prototype.start = async function () {
            await start.call(this);
            console.log('owned-provider-started');
            return this;
          };
          ${
            failure === "setup"
              ? `TableauStandIn.prototype.authorize = () => { throw new Error('injected harness setup failure'); };`
              : `const outbound = IntakeProvider.prototype.outbound;
                 IntakeProvider.prototype.outbound = function () {
                   const result = outbound.call(this);
                   const close = result.close.bind(result);
                   result.close = async () => { await close(); throw new Error('injected harness teardown failure'); };
                   return result;
                 };`
          }
        `;
        await assert.rejects(
          run(
            process.execPath,
            [
              "--test",
              "--test-isolation=none",
              "--test-reporter=spec",
              "--test-name-pattern",
              `^${name}`,
              "--import",
              `data:text/javascript,${encodeURIComponent(injection)}`,
              `test/${file}.test.ts`,
            ],
            { env: { ...process.env, TMPDIR: root }, timeout: 8000 },
          ),
          (error: unknown) => {
            assert.ok(error instanceof Error && "code" in error && "stdout" in error);
            assert.equal(error.code, 1, "the selected test fails and its process exits normally");
            assert.match(String(error.stdout), /owned-provider-started/);
            assert.match(String(error.stdout), new RegExp(`injected harness ${failure} failure`));
            return true;
          },
        );
        assert.deepEqual(await readdir(root), [], "provider certificate directory is removed");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}
