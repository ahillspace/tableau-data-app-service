import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { filesConfiguration } from "../src/files/config.ts";
import { LocalStore } from "../src/files/local.ts";
import { filesDeployment } from "../src/files/service.ts";
import type { IdentityService } from "../src/identity/sessions.ts";
import type { Principal } from "../src/identity/types.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Sealer } from "../src/sealing/sealer.ts";
import type { Workspace } from "../src/storage/registry.ts";
import { testKeys } from "./support/db.ts";

for (const timing of ["before mounting", "after mounting"] as const) {
  for (const operation of ["listing", "creation"] as const) {
    test(`local Files rejects a volume replaced ${timing} before its first ${operation}`, async (t) => {
      const root = await mkdtemp(join(tmpdir(), "files-startup-root-"));
      const moved = `${root}-original`;
      const app = Fastify();
      t.after(async () => {
        await app.close();
        await rm(root, { recursive: true, force: true });
        await rm(moved, { recursive: true, force: true });
      });
      const id = "ab000000-0000-4000-8000-000000000001";
      const seed = new LocalStore({ root });
      await seed.createBucket(id, "assets");
      await seed.close();
      const config = filesConfiguration({ FILES_BACKEND: "local", FILES_LOCAL_ROOT: root });
      assert.ok(config && "backend" in config && config.backend === "local");
      const workspace = { id, state: "active", access: "owner" } as Workspace;
      const principal = { identityId: "owner" } as Principal;
      const deployment = filesDeployment(
        config,
        {
          find: async () => workspace,
          list: async () => [workspace],
          state: async () => workspace.state,
        },
        {
          sealer: new Sealer(testKeys()),
          publicOrigin: "https://service.test",
          identity: { admission: { isRestricted: async () => false } } as IdentityService,
        },
      );
      const replace = async () => {
        await rename(root, moved);
        await mkdir(root);
      };
      if (timing === "before mounting") await replace();
      assert.ok(deployment.open);
      const service = await deployment.open({
        requireCaller: async () => principal,
        requireOperator: async () => principal,
      });
      t.after(() => service.close?.());
      app.setErrorHandler((error, _request, reply) => {
        if (error instanceof ServiceError) return reply.code(error.status).send(error.toBody());
        return reply.code(500).send({ error: "unexpected" });
      });
      await service.routes(app);
      if (timing === "after mounting") await replace();
      const base = `/v1/storage/workspaces/${id}/files/buckets`;
      try {
        const result = await app.inject(
          operation === "listing" ? base : { method: "POST", url: base, payload: { name: "new" } },
        );
        assert.equal(result.statusCode, 502, result.body);
        assert.equal(result.json().error.code, "files-backend-error");
        assert.deepEqual(await readdir(root), []);
      } finally {
        await rm(root, { recursive: true });
        await rename(moved, root);
      }
      const restored = await app.inject(base);
      assert.equal(restored.statusCode, 200, restored.body);
      assert.deepEqual(restored.json().data, [{ name: "assets" }]);
      const created = await app.inject({ method: "POST", url: base, payload: { name: "new" } });
      assert.equal(created.statusCode, 200, created.body);
    });
  }
}
