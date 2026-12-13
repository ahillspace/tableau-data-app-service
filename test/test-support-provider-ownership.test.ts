import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);

for (const failure of ["setup", "teardown"] as const) {
  test(`intakeProviderFixture closes its provider after harness ${failure} failure`, async () => {
    const root = await mkdtemp(join(tmpdir(), "intake-owner-"));
    try {
      const child = `
        import { test } from 'node:test';
        import { IntakeProvider, intakeProviderFixture } from ${JSON.stringify(new URL("./support/intake-providers.ts", import.meta.url).href)};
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
        test('provider ownership during harness ${failure} failure', async (t) => {
          await intakeProviderFixture(t);
          console.log('owned-harness-ready');
        });
      `;
      await assert.rejects(
        run(process.execPath, ["--input-type=module", "--test-reporter=spec", "--eval", child], {
          env: { ...process.env, TMPDIR: root },
          timeout: 8000,
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error && "code" in error && "stdout" in error);
          assert.equal(error.code, 1, "the fixture test fails and its process exits normally");
          const stdout = String(error.stdout);
          assert.match(stdout, /owned-provider-started/);
          assert.match(stdout, new RegExp(`injected harness ${failure} failure`));
          assert.equal(stdout.includes("owned-harness-ready"), failure === "teardown");
          assert.match(stdout, /tests 1\b/);
          assert.match(stdout, /fail 1\b/);
          return true;
        },
      );
      assert.deepEqual(await readdir(root), [], "provider certificate directory is removed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
