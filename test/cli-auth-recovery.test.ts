import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { type CliDeps, tdas } from "../src/cli/tdas.ts";

const projectService = "https://selected.example";
const other = "https://other.example";

test("CLI sign-in recovery keeps the selected installation and credential mode", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tdas-cli-auth-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "tdas-storage.json");
  await writeFile(
    config,
    JSON.stringify({
      service: projectService,
      workspaceId: "c5d73e3d-d0a6-48a9-926f-6718cf16d947",
    }),
  );
  const metadata = JSON.parse(await readFile("dist/release/cli.json", "utf8"));
  execFileSync("tar", ["-xzf", join("dist/release", metadata.filename), "-C", root]);
  const packaged: { tdas: typeof tdas } = await import(
    pathToFileURL(join(root, "package/tdas.js")).href
  );
  for (const [entry, run] of [
    ["source", tdas],
    ["package", packaged.tdas],
  ] as const)
    for (const mode of ["operator", "viewer"] as const)
      for (const selection of ["flag", "loopback", "environment", "saved", "project"] as const) {
        if (selection === "project" && mode === "operator") continue;
        for (const credential of ["missing", "expired"] as const)
          await t.test(`${entry}: ${mode}, ${selection}, ${credential}`, async () => {
            const selected = selection === "loopback" ? "http://127.0.0.1:19090" : projectService;
            const errors: string[] = [];
            const current = mode === "viewer" ? "viewer-current-service" : "current-service";
            const account = mode === "viewer" ? `viewer:${selected}` : selected;
            const saved = new Map([
              ["current-service", other],
              ["viewer-current-service", other],
            ]);
            if (selection === "saved") saved.set(current, selected);
            if (credential === "expired") saved.set(account, "expired-bearer");
            let signingIn = false;
            let viewerCallback: URL | undefined;
            const deps: CliDeps = {
              env: selection === "environment" ? { TDAS_SERVICE: selected } : {},
              store: {
                get: async (key) => saved.get(key),
                set: async (key, value) => {
                  saved.set(key, value);
                },
                delete: async (key) => {
                  saved.delete(key);
                },
              },
              out: () => {},
              err: (text) => errors.push(text),
              fetch: async (request, init) => {
                const url = new URL(String(request));
                assert.equal(url.origin, selected);
                if (!signingIn && saved.get(account) === "fresh-bearer") {
                  assert.equal(
                    new Headers(init?.headers).get("Tableau-Service-Authorization"),
                    "Bearer fresh-bearer",
                  );
                  return Response.json({});
                }
                if (!signingIn) {
                  assert.equal(credential, "expired");
                  return Response.json({ error: { code: "sign-in-required" } }, { status: 401 });
                }
                if (url.pathname === "/v1/app-sign-ins") {
                  const body = JSON.parse(String(init?.body));
                  viewerCallback = new URL(body.loopback.redirectUri);
                  viewerCallback.searchParams.set("state", body.loopback.state);
                  return Response.json({ transactionId: "fixture", url: "/viewer-sign-in" });
                }
                assert.equal(
                  url.pathname,
                  mode === "viewer"
                    ? "/v1/app-sign-ins/fixture/redeem"
                    : "/v1/operator-sign-ins/token",
                );
                return Response.json({ bearer: "fresh-bearer", session: {} });
              },
              open: async (address) => {
                const url = new URL(address);
                assert.equal(url.origin, selected);
                assert.equal(
                  url.pathname,
                  mode === "viewer" ? "/viewer-sign-in" : "/operator-sign-in",
                );
                const callback = viewerCallback ?? new URL(url.searchParams.get("redirect_uri")!);
                if (!viewerCallback)
                  callback.searchParams.set("state", url.searchParams.get("state")!);
                callback.searchParams.set("code", "fixture-code");
                assert.equal((await fetch(callback)).status, 200);
              },
            };
            const args =
              selection === "project"
                ? ["storage", "show", "--config", config]
                : [
                    "whoami",
                    ...(mode === "viewer" ? ["--viewer"] : []),
                    ...(selection === "flag" || selection === "loopback"
                      ? ["--service", selected]
                      : []),
                  ];
            assert.equal(await run(args, deps), credential === "missing" ? 2 : 1);
            const recovery = errors.join("\n").match(/tdas login[^\n]*/);
            assert.ok(recovery, errors.join("\n"));
            const login = recovery[0].slice("tdas ".length).split(" ");
            assert.equal(login.includes("--viewer"), mode === "viewer");
            signingIn = true;
            assert.equal(await run(login, deps), 0, errors.join("\n"));
            assert.equal(saved.get(account), "fresh-bearer");
            assert.equal(saved.get(current), selected);
            signingIn = false;
            assert.equal(await run(args, deps), 0, errors.join("\n"));
          });
      }
});

test("Storage validates the project service before requesting credentials", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tdas-cli-project-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "tdas-storage.json");
  const workspace = "c5d73e3d-d0a6-48a9-926f-6718cf16d947";
  await writeFile(config, JSON.stringify({ service: projectService, workspaceId: workspace }));
  const metadata = JSON.parse(await readFile("dist/release/cli.json", "utf8"));
  execFileSync("tar", ["-xzf", join("dist/release", metadata.filename), "-C", root]);
  const packaged: { tdas: typeof tdas } = await import(
    pathToFileURL(join(root, "package/tdas.js")).href
  );
  for (const [entry, run] of [
    ["source", tdas],
    ["package", packaged.tdas],
  ] as const)
    for (const selection of ["flag", "environment"] as const)
      for (const credential of [false, true])
        await t.test(`${entry}: ${selection}, other credential ${credential}`, async () => {
          const errors: string[] = [];
          const reads: string[] = [];
          const calls: string[] = [];
          const deps: CliDeps = {
            env: selection === "environment" ? { TDAS_SERVICE: other } : {},
            store: {
              get: async (account) => {
                reads.push(account);
                if (account === `viewer:${projectService}`) return "project-bearer";
                if (credential && account === `viewer:${other}`) return "other-bearer";
                return undefined;
              },
              set: async () => assert.fail("unexpected credential write"),
              delete: async () => assert.fail("unexpected credential deletion"),
            },
            open: async () => assert.fail("unexpected sign-in"),
            out: () => {},
            err: (text) => errors.push(text),
            fetch: async (request) => {
              calls.push(String(request));
              return Response.json({});
            },
          };
          const args = [
            "storage",
            "show",
            "--config",
            config,
            ...(selection === "flag" ? ["--service", other] : []),
          ];
          assert.equal(await run(args, deps), 2);
          assert.equal(
            errors[0]!.split("\n")[0],
            `${config} selects the service ${projectService}`,
          );
          assert.deepEqual(reads, []);
          assert.deepEqual(calls, []);
          errors.length = 0;
          assert.equal(await run([...args, "--service", `${projectService}/`], deps), 0);
          assert.deepEqual(calls, [`${projectService}/v1/storage/workspaces/${workspace}`]);
          calls.length = 0;
          errors.length = 0;
          const result = await run(
            ["storage", "show", "--workspace", workspace, "--service", other],
            deps,
          );
          assert.equal(result, credential ? 0 : 2);
          if (credential) assert.deepEqual(calls, [`${other}/v1/storage/workspaces/${workspace}`]);
          else assert.match(errors[0]!, /tdas login --viewer --service https:\/\/other.example/);
        });
});
