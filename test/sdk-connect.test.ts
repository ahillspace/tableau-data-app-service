import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionResponse } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");

for (const stage of ["start", "popup", "definition"] as const) {
  for (const transition of [
    "sign-out",
    "new-sign-in",
    "same-user-sign-in",
    "renewal",
    "popup-failure",
  ] as const) {
    if (transition === "popup-failure" && stage !== "popup") continue;
    for (const failure of [false, true]) {
      if ((transition === "renewal" || transition === "popup-failure") && failure) continue;
      test(`installed SDK Connect at ${stage} respects ${transition} with late ${failure ? "failure" : "success"}`, async () => {
        const listeners = new Set<(event: MessageEvent) => void>();
        const popups: { closed: boolean }[] = [];
        const arrived = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let completePopup = () => {};
        let connectPopup: { closed: boolean } | undefined;
        let lateFailure = false;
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
                          code: connecting && lateFailure ? "provider-denied" : "completion",
                          ...(connecting && lateFailure ? { status: "failed" } : {}),
                        },
                      } as unknown as MessageEvent);
                  };
                  if (connecting) {
                    connectPopup = popup;
                    completePopup = post;
                    if (stage === "popup") arrived.resolve();
                    else queueMicrotask(post);
                  } else queueMicrotask(post);
                },
              },
            };
            popups.push(popup);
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
              return sessionResponse({
                restoreToken: "restore",
                session: { identity: { userId } },
              });
            if (path.endsWith("/restore")) {
              restores++;
              return sessionResponse({ session: { identity: { userId } } });
            }
            if (path.endsWith("/connect")) {
              if (stage === "start") {
                arrived.resolve();
                await release.promise;
              }
              if (stage === "start" && lateFailure)
                return Response.json(
                  { error: { code: "sign-in-required" } },
                  { status: 401, headers: { "tableau-service-error": "1" } },
                );
              return Response.json({ transactionId: "tx", url: "https://service.test/connect/tx" });
            }
            assert.equal(path, "/v1/definitions");
            definitionReads++;
            if (stage === "definition") {
              arrived.resolve();
              await release.promise;
            }
            if (stage === "definition" && lateFailure)
              return Response.json(
                { error: { code: "sign-in-required" } },
                { status: 401, headers: { "tableau-service-error": "1" } },
              );
            return Response.json({ definitions: [{ id: "personal", status: "connected" }] });
          },
        });
        await service.signIn();
        let settled = false;
        const outcome = service.connect("personal").then(
          (definition) => ({ definition, error: undefined }),
          (error: unknown) => ({ definition: undefined, error }),
        );
        connectPopup = popups[1];
        void outcome.then(() => {
          settled = true;
        });
        await arrived.promise;
        if (transition === "sign-out") service.signOut();
        else if (transition === "new-sign-in" || transition === "same-user-sign-in") {
          if (transition === "new-sign-in") userId = "user-b";
          await service.signIn();
        } else if (transition === "renewal") assert.equal(await service.restore(), true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const promptlySettled = settled;
        const pendingListeners = listeners.size;
        const popupClosed = connectPopup?.closed;
        lateFailure = transition === "popup-failure" || (transition !== "renewal" && failure);
        release.resolve();
        if (stage === "popup") completePopup();
        const result = await outcome;
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (transition === "renewal") {
          assert.equal(result.error, undefined);
          assert.equal(result.definition?.status, "connected");
        } else if (transition === "popup-failure") {
          assert.equal(result.definition, undefined);
          assert.equal((result.error as { code: string }).code, "provider-denied");
        } else {
          assert.equal(result.definition, undefined);
          assert.equal((result.error as { code: string }).code, "sign-in-required");
          assert.equal(promptlySettled, true, "cancellation settles before the old work completes");
          assert.equal(pendingListeners, 0, "cancellation removes the popup listener");
          assert.equal(popupClosed, true);
          assert.equal(definitionReads, stage === "definition" ? 1 : 0);
        }
        assert.equal(service.signedIn, transition !== "sign-out");
        assert.equal(restores, transition === "renewal" ? 1 : 0);
        assert.equal(listeners.size, 0);
      });
    }
  }
}
