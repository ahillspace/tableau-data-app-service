import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import Fastify from "fastify";
import type { FilesBackend } from "../../src/files/backend.ts";
import { Downloads } from "../../src/files/downloads.ts";
import { LocalStore } from "../../src/files/local.ts";
import { Files } from "../../src/files/service.ts";
import type { IdentityService } from "../../src/identity/sessions.ts";
import type { Principal } from "../../src/identity/types.ts";
import { ServiceError } from "../../src/platform/errors.ts";
import { Sealer } from "../../src/sealing/sealer.ts";
import type { Workspace } from "../../src/storage/registry.ts";
import { testKeys } from "./db.ts";

export async function filesHttp(t: TestContext, backend?: FilesBackend) {
  const root = await mkdtemp(join(tmpdir(), "files-http-"));
  const downloads = new Downloads(
    new Sealer(testKeys()),
    "https://service.test",
    backend ? "files-download" : "files-local-download",
  );
  const store = new LocalStore({ root });
  const id = "ab000000-0000-4000-8000-000000000001";
  const principal = { identityId: "owner" } as Principal;
  const workspace = { id, state: "active", access: "owner" } as Workspace;
  const files = new Files(
    {
      find: async () => workspace,
      list: async () => [workspace],
      state: async () => workspace.state,
    },
    backend ?? store,
    downloads,
    { admission: { isRestricted: async () => false } } as IdentityService,
  );
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ServiceError) return reply.code(error.status).send(error.toBody());
    return reply.code(500).send({ error: "unexpected" });
  });
  files.routes(app, {
    requireCaller: async () => principal,
    requireOperator: async () => principal,
  });
  await store.createBucket(id, "assets");
  t.after(async () => {
    await app.close();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    app,
    store,
    root,
    id,
    workspace,
    base: `/v1/storage/workspaces/${id}/files/buckets`,
    bucket: `/v1/storage/workspaces/${id}/files/buckets/assets`,
  };
}
