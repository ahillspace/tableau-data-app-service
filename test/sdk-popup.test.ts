import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { sessionResponse } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");

function popupWindow() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const popups: { closed: boolean; navigations: string[]; close(): void }[] = [];
  const window = {
    location: { href: "https://app.test" },
    document: { referrer: "" },
    open() {
      const popup = {
        closed: false,
        navigations: [] as string[],
        close() {
          this.closed = true;
        },
        location: {
          set href(url: string) {
            popup.navigations.push(url);
            queueMicrotask(() => {
              popup.close();
              for (const listener of [...listeners])
                listener({
                  origin: "https://service.test",
                  source: popup,
                  data: {
                    type: url.includes("/connect/")
                      ? "tableau-service:connect"
                      : "tableau-service:sign-in",
                    transactionId: "tx",
                    code: "completion",
                  },
                } as unknown as MessageEvent);
            });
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
  return { window, popups, listeners };
}

for (const operation of ["sign-in", "connect"] as const) {
  for (const lateFailure of [false, true]) {
    for (const held of [false, true]) {
      test(`installed SDK ${operation} settles blank popup closure ${held ? "during held startup" : "before first closure poll"} with late ${lateFailure ? "failure" : "success"}`, async () => {
        const host = popupWindow();
        const arrived = Promise.withResolvers<void>();
        const release = Promise.withResolvers<Response>();
        let hold = false;
        let redemptions = 0;
        let definitionReads = 0;
        const start = (connecting: boolean) =>
          Response.json({
            transactionId: "tx",
            url: `https://service.test/${connecting ? "connect" : "sign-in"}/tx`,
          });
        const service = createService({
          origin: "https://service.test",
          appId: "a",
          window: host.window,
          fetch: async (url) => {
            const path = new URL(String(url)).pathname;
            if (path === "/v1/app-sign-ins" || path.endsWith("/connect")) {
              if (hold) {
                arrived.resolve();
                return release.promise;
              }
              return start(path.endsWith("/connect"));
            }
            if (path.endsWith("/redeem")) {
              redemptions++;
              return sessionResponse({ restoreToken: "restore" });
            }
            assert.equal(path, "/v1/definitions");
            definitionReads++;
            return Response.json({ definitions: [{ id: "personal", status: "connected" }] });
          },
        });
        if (operation === "connect") await service.signIn();
        hold = true;
        let settled = false;
        const outcome = (operation === "sign-in" ? service.signIn() : service.connect("personal"))
          .then(
            () => undefined,
            (error: unknown) => error,
          )
          .then((error) => {
            settled = true;
            return error;
          });
        await arrived.promise;
        const popup = host.popups.at(-1)!;
        popup.close();
        await new Promise((resolve) => setTimeout(resolve, held ? 650 : 30));
        const promptlySettled = settled;
        const waitingListeners = host.listeners.size;
        release.resolve(
          lateFailure
            ? Response.json({ error: { code: "startup-unavailable" } }, { status: 503 })
            : start(operation === "connect"),
        );
        const error = await outcome;
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (held) {
          assert.equal(promptlySettled, true, "closure settles while startup is still held");
          assert.equal(waitingListeners, 0, "closure releases its message listener");
        }
        assert.equal((error as { code: string }).code, "popup-closed");
        assert.deepEqual(popup.navigations, [], "late startup cannot navigate the closed popup");
        assert.equal(redemptions, operation === "connect" ? 1 : 0);
        assert.equal(definitionReads, 0);
        assert.equal(service.signedIn, operation === "connect");
        hold = false;
        if (operation === "sign-in") await service.signIn();
        else assert.equal((await service.connect("personal")).status, "connected");
        assert.equal(service.signedIn, true);
        assert.equal(host.listeners.size, 0);
      });
    }
  }
}

for (const stage of ["start", "redeem"] as const) {
  for (const transition of ["sign-out", "replacement"] as const) {
    for (const late of ["success", "http-error", "transport-error"] as const) {
      test(`installed SDK sign-in at ${stage} cancels on ${transition} before late ${late}`, async () => {
        const host = popupWindow();
        const arrived = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let older = true;
        const service = createService({
          origin: "https://service.test",
          appId: "a",
          window: host.window,
          fetch: async (url) => {
            const path = new URL(String(url)).pathname;
            const oldRequest = older;
            if (
              oldRequest &&
              (stage === "start" ? path === "/v1/app-sign-ins" : path.endsWith("/redeem"))
            ) {
              arrived.resolve();
              await release.promise;
              if (late === "http-error")
                return Response.json({ error: { code: "old-unavailable" } }, { status: 503 });
              if (late === "transport-error") throw new TypeError("old network failure");
            }
            if (path === "/v1/app-sign-ins")
              return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
            assert.ok(path.endsWith("/redeem"));
            return sessionResponse({
              restoreToken: oldRequest ? "old-token" : "new-token",
              session: { userName: oldRequest ? "Older" : "Current" },
            });
          },
        });
        let settled = false;
        const outcome = service
          .signIn()
          .then(
            () => ({ error: undefined }),
            (error: unknown) => ({ error }),
          )
          .then((result) => {
            settled = true;
            return result;
          });
        await arrived.promise;
        older = false;
        if (transition === "replacement") await service.signIn();
        else service.signOut();
        await new Promise<void>((resolve) => setImmediate(resolve));
        const promptlySettled = settled;
        const waitingListeners = host.listeners.size;
        release.resolve();
        const result = await outcome;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(promptlySettled, true, "old attempt settles before its request is released");
        assert.equal((result.error as { code: string }).code, "sign-in-cancelled");
        assert.equal(waitingListeners, 0);
        assert.equal(host.listeners.size, 0);
        assert.equal(service.signedIn, transition === "replacement");
        assert.equal(
          service.session?.userName,
          transition === "replacement" ? "Current" : undefined,
        );
        assert.equal(
          host.popups.every((popup) => popup.closed),
          true,
        );
        if (stage === "start") assert.deepEqual(host.popups[0]!.navigations, []);
        if (transition === "sign-out") assert.equal(await service.restore(), false);
      });
    }
  }
}

for (const stage of ["start", "redeem"] as const) {
  for (const lateFailure of [false, true]) {
    test(`shipped discovery keeps replacement success after late ${stage} ${lateFailure ? "failure" : "success"}`, async () => {
      const host = popupWindow();
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let older = true;
      let click!: () => Promise<void>;
      const result = { textContent: "" };
      const page = readFileSync(
        new URL("../dist/release/example/index.html", import.meta.url),
        "utf8",
      );
      const script = /<script type="module">([\s\S]*?)<\/script>/.exec(page)?.[1];
      assert.ok(script);
      runInNewContext(script.replace(/import \{ createService \} from "[^"]+";/, ""), {
        window: { location: { origin: "https://service.test" } },
        document: {
          querySelector: (selector: string) =>
            selector === "#result"
              ? result
              : {
                  addEventListener: (_name: string, callback: () => Promise<void>) => {
                    click = callback;
                  },
                },
        },
        createService: (options: Parameters<typeof createService>[0]) =>
          createService({
            ...options,
            window: host.window,
            fetch: async (url) => {
              const path = new URL(String(url)).pathname;
              if (
                older &&
                (stage === "start" ? path === "/v1/app-sign-ins" : path.endsWith("/redeem"))
              ) {
                arrived.resolve();
                await release.promise;
                if (lateFailure) throw new TypeError("old network failure");
              }
              if (path === "/v1/app-sign-ins")
                return Response.json({
                  transactionId: "tx",
                  url: "https://service.test/sign-in/tx",
                });
              if (path.endsWith("/redeem"))
                return sessionResponse({
                  restoreToken: "restore",
                  session: { appId: options.appId },
                });
              assert.equal(path, "/v1/discovery");
              return Response.json({ viewer: "current" });
            },
          }),
      });
      const previous = click();
      await arrived.promise;
      older = false;
      await click();
      assert.deepEqual(JSON.parse(result.textContent), { viewer: "current" });
      release.resolve();
      await previous;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(JSON.parse(result.textContent), { viewer: "current" });
      assert.equal(host.listeners.size, 0);
    });
  }
}
