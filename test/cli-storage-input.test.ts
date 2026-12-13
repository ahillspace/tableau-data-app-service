import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { type CliDeps, tdas } from "../src/cli/tdas.ts";

const origin = "https://service.example";
const workspace = "c5d73e3d-d0a6-48a9-926f-6718cf16d947";

async function commands(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "tdas-cli-storage-input-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const metadata = JSON.parse(await readFile("dist/release/cli.json", "utf8"));
  execFileSync("tar", ["-xzf", join("dist/release", metadata.filename), "-C", root]);
  const packaged: { tdas: typeof tdas } = await import(
    pathToFileURL(join(root, "package/tdas.js")).href
  );
  return {
    root,
    entries: [
      { name: "source", run: tdas },
      { name: "package", run: packaged.tdas },
    ],
  };
}

function dependencies() {
  const sent: { pathname: string; payload: unknown }[] = [];
  const errors: string[] = [];
  const deps: CliDeps = {
    fetch: async (request, init) => {
      sent.push({
        pathname: new URL(String(request)).pathname,
        payload: JSON.parse(String(init?.body)),
      });
      return Response.json({ data: {} });
    },
    store: {
      get: async (account) =>
        account === "viewer-current-service"
          ? origin
          : account === `viewer:${origin}`
            ? "synthetic-viewer"
            : undefined,
      set: async () => assert.fail("unexpected credential write"),
      delete: async () => assert.fail("unexpected credential deletion"),
    },
    env: {},
    open: async () => assert.fail("unexpected browser"),
    out: () => {},
    err: (text) => errors.push(text),
  };
  return { deps, sent, errors };
}

test("Storage exploration rejects the other command's parameter options before submission", async (t) => {
  const { root, entries } = await commands(t);
  const sqlFile = join(root, "query.sql");
  const graphFile = join(root, "mutation.graphql");
  const sql = "select $1::numeric as price;";
  const query = 'mutation Price($price: String = "1.00") { setPrice(price: $price) }';
  await writeFile(sqlFile, sql);
  await writeFile(graphFile, query);
  for (const entry of entries)
    await t.test(entry.name, async () => {
      const { deps, sent, errors } = dependencies();
      const run = (action: string, ...options: string[]) =>
        entry.run(
          [
            "storage",
            action,
            "--viewer",
            "--service",
            origin,
            "--workspace",
            workspace,
            "--file",
            action === "query" ? sqlFile : graphFile,
            ...options,
          ],
          deps,
        );
      for (const [action, options, rejected] of [
        ["graphql", ["--values", '["9.99"]'], "values"],
        ["graphql", ["--variables", '{"price":"9.99"}', "--values", '["9.99"]'], "values"],
        ["query", ["--variables", '{"price":"9.99"}'], "variables"],
        ["query", ["--values", '["9.99"]', "--variables", '{"price":"9.99"}'], "variables"],
        ["query", ["--operation-name", "Price"], "operation-name"],
        ["query", ["--values", '["9.99"]', "--operation-name", "Price"], "operation-name"],
      ] as const) {
        errors.length = 0;
        assert.equal(await run(action, ...options), 2, `${action} accepted --${rejected}`);
        assert.match(
          errors.join("\n"),
          new RegExp(`--${rejected} is not an option for storage ${action}`),
        );
        assert.deepEqual(sent, []);
      }
      assert.equal(await run("query", "--values", '["9.99"]'), 0, errors.join("\n"));
      assert.deepEqual(sent.pop(), {
        pathname: `/v1/storage/workspaces/${workspace}/query`,
        payload: { sql, values: ["9.99"] },
      });
      assert.equal(
        await run("graphql", "--variables", '{"price":"9.99"}', "--operation-name", "Price"),
        0,
        errors.join("\n"),
      );
      assert.deepEqual(sent.pop(), {
        pathname: `/v1/storage/workspaces/${workspace}/graphql`,
        payload: { query, variables: { price: "9.99" }, operationName: "Price" },
      });
      assert.equal(await run("graphql", "--variables", '{"id":9007199254740993}'), 0);
      assert.deepEqual(sent.pop(), {
        pathname: `/v1/storage/workspaces/${workspace}/graphql`,
        payload: { query, variables: { id: 9007199254740992 } },
      });
      for (const action of ["query", "graphql"])
        assert.equal(await run(action), 0, errors.join("\n"));
      assert.deepEqual(sent, [
        { pathname: `/v1/storage/workspaces/${workspace}/query`, payload: { sql } },
        { pathname: `/v1/storage/workspaces/${workspace}/graphql`, payload: { query } },
      ]);
    });
});

test("Storage exploration rejects invalid UTF-8 SQL before submission and preserves valid Unicode", async (t) => {
  const { root, entries } = await commands(t);
  const file = join(root, "explore.sql");
  for (const entry of entries)
    await t.test(entry.name, async () => {
      const { deps, sent, errors } = dependencies();
      const run = () =>
        entry.run(["storage", "query", "--workspace", workspace, "--file", file], deps);
      for (const invalid of [
        Buffer.from("select * from product where title = 'Café';", "latin1"),
        Buffer.concat([Buffer.from("select '"), Buffer.from([0xe2, 0x82])]),
      ]) {
        await writeFile(file, invalid);
        assert.equal(await run(), 2, errors.join("\n"));
        assert.match(errors.join("\n"), /SQL document must be valid UTF-8/);
        assert.deepEqual(sent, []);
      }
      const sql = "\ufeffselect 'Café', '東京', '�';\n";
      await writeFile(file, sql);
      assert.equal(await run(), 0, errors.join("\n"));
      assert.deepEqual(sent, [
        { pathname: `/v1/storage/workspaces/${workspace}/query`, payload: { sql } },
      ]);
    });
});

test("Storage query rejects changed integer parameters and preserves other JSON values", async (t) => {
  const { root, entries } = await commands(t);
  const file = join(root, "lookup.sql");
  const sql = "select $1::bigint as id";
  await writeFile(file, sql);
  for (const entry of entries)
    await t.test(entry.name, async () => {
      const { deps, sent, errors } = dependencies();
      const run = (values: string) =>
        entry.run(
          ["storage", "query", "--workspace", workspace, "--file", file, "--values", values],
          deps,
        );
      for (const literal of [
        "9007199254740993",
        "-9007199254740993",
        "9007199254740993.0",
        "90071992547409930e-1",
      ]) {
        errors.length = 0;
        assert.equal(await run(`[${literal}]`), 2, errors.join("\n"));
        assert.match(errors.join("\n"), /integer.*decimal string/i);
        assert.deepEqual(sent, []);
      }
      const input =
        '["9007199254740993","-9007199254740993",1.25,9007199254740992,-9007199254740992,9.007199254740994e15,1e30,null,true,{"id":"9007199254740993"}]';
      assert.equal(await run(input), 0, errors.join("\n"));
      assert.deepEqual(sent, [
        {
          pathname: `/v1/storage/workspaces/${workspace}/query`,
          payload: { sql, values: JSON.parse(input) },
        },
      ]);
      assert.equal(await run('[{"ids":[9007199254740993]}]'), 2);
      assert.equal(sent.length, 1);
    });
});

test("Storage query rejects overflowing numbers before serialization and preserves null", async (t) => {
  const { root, entries } = await commands(t);
  const file = join(root, "numeric.sql");
  const sql = "select $1::numeric as amount";
  await writeFile(file, sql);
  for (const entry of entries)
    await t.test(entry.name, async () => {
      const { deps, sent, errors } = dependencies();
      const run = (values: string) =>
        entry.run(
          ["storage", "query", "--workspace", workspace, "--file", file, "--values", values],
          deps,
        );
      for (const input of [
        "[1e309]",
        "[-1e309]",
        '[{"amount":1e309}]',
        '[{"nested":[null,-1e309]}]',
      ]) {
        errors.length = 0;
        assert.equal(await run(input), 2, `${input}: ${errors.join("\n")}`);
        assert.match(errors.join("\n"), /finite.*decimal string/i);
        assert.deepEqual(sent, []);
      }
      const input =
        '[null,1.25,9007199254740992,1e30,1e308,"1e309","-1e309",{"nested":[null,true,1.7976931348623157e308]}]';
      assert.equal(await run(input), 0, errors.join("\n"));
      assert.deepEqual(sent, [
        {
          pathname: `/v1/storage/workspaces/${workspace}/query`,
          payload: { sql, values: JSON.parse(input) },
        },
      ]);
    });
});

test("Storage GraphQL rejects overflowing variables before serialization and preserves null", async (t) => {
  const { root, entries } = await commands(t);
  const file = join(root, "update.graphql");
  const query =
    "mutation Update($input: ProductInput!) { updateProduct(input: $input) { product { price } } }";
  await writeFile(file, query);
  for (const entry of entries)
    await t.test(entry.name, async () => {
      const { deps, sent, errors } = dependencies();
      const run = (variables: string) =>
        entry.run(
          [
            "storage",
            "graphql",
            "--workspace",
            workspace,
            "--file",
            file,
            "--variables",
            variables,
          ],
          deps,
        );
      for (const input of [
        '{"price":1e309}',
        '{"price":-1e309}',
        '{"input":{"price":1e309}}',
        '{"input":{"prices":[null,-1e309]}}',
      ]) {
        errors.length = 0;
        assert.equal(await run(input), 2, `${input}: ${errors.join("\n")}`);
        assert.match(errors.join("\n"), /--variables.*finite.*decimal string/i);
        assert.deepEqual(sent, []);
      }
      const input =
        '{"input":{"price":null,"prices":[1.25,1e30,1e308,1.7976931348623157e308,"1e309","-1e309",true]}}';
      assert.equal(await run(input), 0, errors.join("\n"));
      assert.deepEqual(sent, [
        {
          pathname: `/v1/storage/workspaces/${workspace}/graphql`,
          payload: { query, variables: JSON.parse(input) },
        },
      ]);
    });
});
