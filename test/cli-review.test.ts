import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "../src/cli/auth.ts";
import { browserLaunch, type CliDeps, tdas } from "../src/cli/tdas.ts";

function dependencies(fetch: typeof globalThis.fetch) {
  const out: string[] = [],
    err: string[] = [];
  const deps: CliDeps = {
    fetch,
    store: {
      get: async (key) => (key === "current-service" ? "https://service.test" : "bearer"),
      set: async () => {},
      delete: async () => {},
    },
    open: async () => assert.fail("unexpected browser"),
    env: {},
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  };
  return { deps, out, err };
}
test("CLI update and redefine preserve explicit file preconditions and default only omitted versions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tdas-cli-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "changes.json");
  for (const action of ["update", "redefine"])
    for (const expectedVersion of [3, undefined]) {
      await writeFile(
        file,
        JSON.stringify({
          displayName: "Changed",
          ...(expectedVersion === undefined ? {} : { expectedVersion }),
        }),
      );
      let sent: Record<string, unknown> | undefined;
      const { deps, err } = dependencies((async (_url, init) => {
        if (init?.method === "GET") return Response.json({ definition: { version: 7 } });
        sent = JSON.parse(String(init?.body));
        return Response.json({ definition: {} });
      }) as typeof fetch);
      assert.equal(await tdas(["definitions", action, "fixture", file], deps), 0, err.join("\n"));
      assert.equal(sent?.expectedVersion, expectedVersion ?? 7);
    }
});

test("CLI JSON commands reject HTML and empty successful statuses while preserving HTTP errors", async () => {
  for (const response of [
    new Response("<html>Proxy home</html>"),
    new Response(""),
    new Response(null, { status: 204 }),
    new Response(null, { status: 205 }),
  ]) {
    const { deps, out, err } = dependencies((async () => response) as typeof fetch);
    assert.equal(await tdas(["discover"], deps), 1);
    assert.deepEqual(out, []);
    assert.match(err.join("\n"), /JSON/);
  }
  const { deps } = dependencies((async () => new Response(null, { status: 204 })) as typeof fetch);
  await assert.rejects(
    new Client(deps, "https://service.test", "bearer").call("DELETE", "/v1/admin/sites"),
    /empty JSON response/,
  );
  const failed = dependencies((async () =>
    Response.json(
      { error: { code: "unavailable", message: "Temporarily unavailable" } },
      { status: 503 },
    )) as typeof fetch);
  assert.equal(await tdas(["discover"], failed.deps), 1);
  assert.deepEqual(failed.out, []);
  assert.match(failed.err.join("\n"), /Temporarily unavailable/);
});

test("CLI operator consent denial completes promptly only with its own loopback state", async () => {
  let opened = false;
  const { deps, err } = dependencies((async () => {
    throw new Error("denial must not redeem a token");
  }) as typeof fetch);
  deps.open = async (url) => {
    opened = true;
    const signIn = new URL(url);
    const callback = new URL(signIn.searchParams.get("redirect_uri")!);
    callback.searchParams.set("error", "access_denied");
    callback.searchParams.set("state", "unmatched-state");
    assert.equal((await fetch(callback)).status, 400);
    callback.searchParams.set("state", signIn.searchParams.get("state")!);
    assert.equal((await fetch(callback)).status, 200);
  };
  assert.equal(await tdas(["login", "--service", "https://service.test"], deps), 1);
  assert.equal(opened, true);
  assert.match(err.join("\n"), /denied/);
});

test("CLI operator add preserves explicit default-site content URL and rejects omission", async () => {
  let sent: unknown;
  const { deps, err } = dependencies((async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({ operator: {} });
  }) as typeof fetch);
  assert.equal(await tdas(["operators", "add", "server", "", "viewer"], deps), 0, err.join("\n"));
  assert.deepEqual(sent, { deploymentId: "server", siteContentUrl: "", username: "viewer" });
  sent = undefined;
  assert.equal(await tdas(["operators", "add", "server"], deps), 2);
  assert.equal(sent, undefined);
});

test("Windows browser launch carries the complete operator URL as environment data", () => {
  const url =
    "https://service.test/operator?redirect_uri=http%3A%2F%2Flocalhost&state=state&code_challenge=proof";
  const launch = browserLaunch(url, "win32");
  assert.equal(launch.command, "powershell.exe");
  assert.equal(launch.env.TDAS_BROWSER_URL, url);
  assert.ok(!launch.args.some((arg) => arg.includes(url)));
  assert.equal(launch.args.at(-1), "Start-Process -FilePath $env:TDAS_BROWSER_URL");
});
