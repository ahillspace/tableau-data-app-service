import assert from "node:assert/strict";
import { test } from "node:test";

const sdkModule = "../dist/sdk/index.js";
const storageModule = "../dist/sdk/storage.js";
const { ServiceError } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");
const { workspace } = (await import(storageModule)) as typeof import("../src/sdk/storage.ts");

test("Files SDK normalizes transport errors and preserves service errors", async () => {
  const failed = files(
    {
      request: async () => {
        throw new TypeError("network unavailable");
      },
    },
    "w",
  );
  const result = await failed.from("assets").list();
  assert.equal(result.data, null);
  assert.ok(result.error);
  assert.ok(result.error instanceof ServiceError);
  assert.equal(result.error.code, "files-request-failed");
  assert.equal(result.error.status, 0);
  const denied = new ServiceError("files-forbidden", "Denied", 403);
  const service = files(
    {
      request: async () => {
        throw denied;
      },
    },
    "w",
  );
  assert.equal((await service.listBuckets()).error, denied);
  assert.ok((await service.listBuckets()).error instanceof ServiceError);
});

function files(service: Parameters<typeof workspace>[0], workspaceId: string) {
  return workspace(service, workspaceId).files;
}
