import assert from "node:assert/strict";
import { test } from "node:test";
import { API_DRAIN_GRACE_MS } from "../src/http/app.ts";
import { standIn } from "./support/https.ts";
import { intakeFixture } from "./support/intake.ts";

test("API shutdown bounds the drain of an ordinary continuing native response", async (t) => {
  const provider = await standIn((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("ordinary stream\n");
    const timer = setInterval(() => res.write("next\n"), 100);
    res.once("close", () => clearInterval(timer));
  });
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => provider.close());
  const f = await intakeFixture();
  resources.defer(() => f.close());
  await f.c.definitions.create("test", {
    id: "stream",
    displayName: "Stream",
    authentication: { method: "none" },
    ownership: "shared",
    audience: [f.siteId],
    apiHosts: [provider.origin],
    privateHosts: true,
  });
  const response = await f.call("/v1/native/stream/feed", { bearer: f.app.bearer });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  let timeout: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(
      () => reject(new Error("native stream held shutdown open")),
      API_DRAIN_GRACE_MS + 5000,
    );
  });
  try {
    await Promise.race([f.api.close(), limit]);
  } finally {
    clearTimeout(timeout);
    await reader.cancel().catch(() => {});
  }
  assert.ok(f.lines.some((line) => line.includes("API drain grace elapsed")));
});
