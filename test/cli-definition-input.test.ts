import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { intakeFixture } from "./support/intake.ts";

const runner = `
const [entry, origin, bearer, ...args] = process.argv.slice(1);
const { tdas } = await import(entry);
process.exitCode = await tdas(args, {
  fetch,
  store: {
    get: async (key) => key === "current-service" ? origin : key === origin ? bearer : undefined,
    set: async () => { throw new Error("unexpected credential write"); },
    delete: async () => { throw new Error("unexpected credential deletion"); },
  },
  env: {},
  open: async () => { throw new Error("unexpected browser"); },
  out: (text) => process.stdout.write(text + "\\n"),
  err: (text) => process.stderr.write(text + "\\n"),
});`;

function invoke(entry: string, origin: string, bearer: string, args: string[], input?: Buffer) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", runner, entry, origin, bearer, ...args],
      {
        stdio: "pipe",
        timeout: 15_000,
      },
    );
    let out = "",
      err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      err += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out, err }));
    child.stdin.end(input);
  });
}

test("definition JSON input rejects malformed UTF-8 without changing persisted text", async (t) => {
  const f = await intakeFixture();
  t.after(() => f.close());
  const root = await mkdtemp(join(tmpdir(), "tdas-cli-definition-input-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const metadata = JSON.parse(await readFile("dist/release/cli.json", "utf8"));
  execFileSync("tar", ["-xzf", join("dist/release", metadata.filename), "-C", root]);
  const file = join(root, "definition.json");
  for (const [name, entry] of [
    ["source", new URL("../src/cli/tdas.ts", import.meta.url).href],
    ["package", pathToFileURL(join(root, "package/tdas.js")).href],
  ] as const)
    for (const source of ["file", "stdin"] as const)
      await t.test(`${name}, ${source}`, async () => {
        const id = `${name}-${source}`;
        const definition = {
          id,
          displayName: "Café 東京 😀 �",
          ownership: "shared",
          authentication: { method: "static" },
          apiHosts: ["https://provider.test"],
          audience: [f.siteId],
        };
        const run = async (action: string, bytes: Buffer) => {
          if (source === "file") await writeFile(file, bytes);
          return invoke(
            entry,
            f.origin,
            f.grant.bearer,
            [
              "definitions",
              action,
              ...(action === "create" ? [] : [id]),
              source === "file" ? file : "-",
            ],
            source === "stdin" ? bytes : undefined,
          );
        };
        const created = await run("create", Buffer.from(JSON.stringify(definition)));
        assert.equal(created.code, 0, created.err);
        assert.equal(JSON.parse(created.out).definition.displayName, definition.displayName);
        const before = await (await f.call(`/v1/admin/definitions/${id}`)).json();
        for (const action of ["update", "redefine"]) {
          const result = await run(
            action,
            Buffer.from(
              JSON.stringify({ ...(action === "redefine" ? definition : {}), displayName: "Café" }),
              "latin1",
            ),
          );
          assert.equal(result.code, 2, `${action}: ${result.err}`);
          assert.match(result.err, /must be valid UTF-8/);
          assert.equal(result.out, "");
          assert.deepEqual(await (await f.call(`/v1/admin/definitions/${id}`)).json(), before);
        }
        const invalidJson = await run("update", Buffer.from('{"displayName":'));
        assert.equal(invalidJson.code, 2);
        assert.match(invalidJson.err, /is not valid JSON/);
        const displayName = "Renamed Café 東京 😀 �";
        const changed = await run("update", Buffer.from(JSON.stringify({ displayName })));
        assert.equal(changed.code, 0, changed.err);
        assert.equal(
          (await (await f.call(`/v1/admin/definitions/${id}`)).json()).definition.displayName,
          displayName,
        );
      });
});
