import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionResponse } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");

for (const stage of ["start", "popup", "definition"] as const) {
  for (const transition of ["sign-out", "new-sign-in", "renewal"] as const) {
    test(`installed SDK Connect at ${stage} respects ${transition}`, async () => {
      const listeners = new Set<(event: MessageEvent) => void>();
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let completePopup = () => {};
      let restores = 0;
      let definitionReads = 0;
      let userId = "user-a";
      const window = {
        location: { href: "https://app.test" },
        document: { referrer: "" },
        open() {
          const popup = {
            closed: false,
            close() {
              this.closed = true;
            },
            location: {
              set href(url: string) {
                const connecting = url.includes("/connect/");
                const post = () => {
                  for (const listener of [...listeners])
                    listener({
                      origin: "https://service.test",
                      source: popup,
                      data: {
                        type: connecting ? "tableau-service:connect" : "tableau-service:sign-in",
                        transactionId: "tx",
                        code: "completion",
                      },
                    } as unknown as MessageEvent);
                };
                if (connecting) {
                  completePopup = post;
                  if (stage === "popup") arrived.resolve();
                  else queueMicrotask(post);
                } else queueMicrotask(post);
              },
            },
          };
          return popup;
        },
        addEventListener: (_name: string, listener: (event: MessageEvent) => void) =>
          listeners.add(listener),
        removeEventListener: (_name: string, listener: (event: MessageEvent) => void) =>
          listeners.delete(listener),
      } as unknown as Window;
      const service = createService({
        origin: "https://service.test",
        appId: "a",
        window,
        fetch: async (url) => {
          const path = new URL(String(url)).pathname;
          if (path === "/v1/app-sign-ins")
            return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
          if (path.endsWith("/redeem"))
            return sessionResponse({ restoreToken: "restore", session: { identity: { userId } } });
          if (path.endsWith("/restore")) {
            restores++;
            return sessionResponse({ session: { identity: { userId } } });
          }
          if (path.endsWith("/connect")) {
            if (stage === "start") {
              arrived.resolve();
              await release.promise;
            }
            return Response.json({ transactionId: "tx", url: "https://service.test/connect/tx" });
          }
          assert.equal(path, "/v1/definitions");
          definitionReads++;
          if (stage === "definition") {
            arrived.resolve();
            await release.promise;
          }
          return Response.json({ definitions: [{ id: "personal", status: "connected" }] });
        },
      });
      await service.signIn();
      const outcome = service.connect("personal").then(
        (definition) => ({ definition, error: undefined }),
        (error: unknown) => ({ definition: undefined, error }),
      );
      await arrived.promise;
      if (transition === "sign-out") service.signOut();
      else if (transition === "new-sign-in") {
        userId = "user-b";
        await service.signIn();
      } else assert.equal(await service.restore(), true);
      release.resolve();
      if (stage === "popup") completePopup();
      const result = await outcome;
      if (transition === "renewal") {
        assert.equal(result.error, undefined);
        assert.equal(result.definition?.status, "connected");
      } else {
        assert.equal(result.definition, undefined);
        assert.ok(result.error instanceof Error);
        assert.equal(definitionReads, stage === "definition" ? 1 : 0);
      }
      assert.equal(service.signedIn, transition !== "sign-out");
      assert.equal(restores, transition === "renewal" ? 1 : 0);
      assert.equal(listeners.size, 0);
    });
  }
}
