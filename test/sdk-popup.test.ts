import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { restorableService, sessionResponse } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");

function popupWindow(message?: Record<string, unknown>) {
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
                  data: message ?? {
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
  for (const httpStatus of [503, 401, undefined]) {
    test(`installed SDK ${operation} preserves popup HTTP status ${httpStatus ?? "absent"}`, async () => {
      const host = popupWindow({
        type: operation === "connect" ? "tableau-service:connect" : "tableau-service:error",
        transactionId: "tx",
        ...(operation === "connect" ? { status: "failed" } : {}),
        code: "tableau-unavailable",
        ...(httpStatus === undefined ? {} : { httpStatus }),
      });
      const options = {
        origin: "https://service.test",
        appId: "a",
        window: host.window,
        fetch: async (url: RequestInfo | URL) =>
          String(url).endsWith("/restore")
            ? sessionResponse()
            : Response.json({
                transactionId: "tx",
                url: `https://service.test/${operation}/tx`,
              }),
      };
      const service =
        operation === "connect"
          ? await restorableService(options, undefined, createService)
          : createService(options);
      if (operation === "connect") await service.restore();
      await assert.rejects(
        operation === "connect" ? service.connect("personal") : service.signIn(),
        {
          code: "tableau-unavailable",
          status: httpStatus ?? 0,
        },
      );
      assert.equal(host.listeners.size, 0);
      assert.equal(host.popups[0]?.closed, true);
      assert.equal(service.signedIn, operation === "connect");
    });
  }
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
        assert.equal((error as { status: number }).status, 0);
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

for (const restoreStatus of [200, 401]) {
  for (const immediate of [false, true]) {
    test(`closed Connect cannot restore or replay after a late marked 401 with restore ${restoreStatus}, released ${immediate ? "immediately" : "after rejection"}`, async () => {
      const host = popupWindow();
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let connects = 0;
      let restores = 0;
      const service = createService({
        origin: "https://service.test",
        appId: "a",
        window: host.window,
        fetch: async (url) => {
          const path = new URL(String(url)).pathname;
          if (path === "/v1/app-sign-ins")
            return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
          if (path.endsWith("/redeem")) return sessionResponse({ restoreToken: "restore" });
          if (path.endsWith("/restore")) {
            restores++;
            return restoreStatus === 200 ? sessionResponse() : new Response(null, { status: 401 });
          }
          if (path.endsWith("/connect")) {
            connects++;
            if (connects === 1) {
              arrived.resolve();
              await release.promise;
              return Response.json(
                { error: { code: "sign-in-required" } },
                {
                  status: 401,
                  headers: { "tableau-service-error": "1" },
                },
              );
            }
            return Response.json({ transactionId: "tx", url: "https://service.test/connect/tx" });
          }
          assert.equal(path, "/v1/definitions");
          return Response.json({ definitions: [{ id: "personal", status: "connected" }] });
        },
      });
      await service.signIn();
      const outcome = service.connect("personal").catch((error: unknown) => error);
      await arrived.promise;
      host.popups.at(-1)!.close();
      if (immediate) release.resolve();
      assert.equal(((await outcome) as { code: string }).code, "popup-closed");
      if (!immediate) release.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(restores, 0, "closed startup cannot change shared authentication state");
      assert.equal(connects, 1, "closed startup cannot create another transaction");
      assert.equal(service.signedIn, true);
      assert.equal((await service.connect("personal")).status, "connected");
      assert.equal(connects, 2, "a fresh viewer action can retry");
      assert.equal(host.listeners.size, 0);
    });
  }
}

test("malformed Connect ID leaves no blank popup or listener", async () => {
  const host = popupWindow();
  let requests = 0;
  const service = createService({
    origin: "https://service.test",
    appId: "a",
    window: host.window,
    fetch: async () => {
      requests++;
      throw new Error("unexpected request");
    },
  });
  await assert.rejects(async () => service.connect("\ud800"), URIError);
  assert.equal(
    host.popups.every((popup) => popup.closed),
    true,
  );
  assert.equal(host.listeners.size, 0);
  assert.equal(requests, 0);
});

for (const immediate of [false, true]) {
  test(`closing Connect while restoring preserves a sibling's shared restore and request, released ${immediate ? "immediately" : "after rejection"}`, async () => {
    const host = popupWindow();
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    let restores = 0;
    let connects = 0;
    let definitions = 0;
    const service = createService({
      origin: "https://service.test",
      appId: "a",
      window: host.window,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/v1/app-sign-ins")
          return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
        if (path.endsWith("/redeem")) return sessionResponse({ restoreToken: "restore" });
        if (path.endsWith("/restore")) {
          restores++;
          arrived.resolve();
          return release.promise;
        }
        if (path.endsWith("/connect")) {
          connects++;
          return Response.json({ transactionId: "tx", url: "https://service.test/connect/tx" });
        }
        assert.equal(path, "/v1/definitions");
        definitions++;
        return Response.json({ definitions: [{ id: "personal", status: "connected" }] });
      },
    });
    await service.signIn();
    service.signOut();
    const outcome = service.connect("personal").catch((error: unknown) => error);
    await arrived.promise;
    const sibling = service.definitions();
    host.popups.at(-1)!.close();
    if (immediate) release.resolve(sessionResponse());
    assert.equal(((await outcome) as { code: string }).code, "popup-closed");
    if (!immediate) release.resolve(sessionResponse());
    assert.equal((await sibling)[0]?.status, "connected");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(restores, 1);
    assert.equal(definitions, 1);
    assert.equal(connects, 0, "closed Connect cannot send when the sibling's restore finishes");
    assert.equal(service.signedIn, true);
    assert.equal((await service.connect("personal")).status, "connected");
    assert.equal(connects, 1);
  });
}

for (const stage of ["request", "session-body", "error-body"] as const) {
  for (const recovery of [false, true]) {
    for (const replacement of ["restore", "sign-in"] as const) {
      for (const lateFailure of [false, true]) {
        test(`installed SDK sign-out releases shared ${recovery ? "recovery" : "initial"} restore at ${stage} before replacement ${replacement} and late ${lateFailure ? "failure" : "response"}`, async () => {
          const host = popupWindow();
          const arrived = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const oldBody = await sessionResponse({ session: { userName: "Older" } }).text();
          let hold = false;
          let sends = 0;
          let restores = 0;
          const service = await restorableService(
            {
              origin: "https://service.test",
              appId: "a",
              attribution: {},
              window: host.window,
              fetch: async (url) => {
                const path = new URL(String(url)).pathname;
                if (path === "/v1/app-sign-ins")
                  return Response.json({
                    transactionId: "tx",
                    url: "https://service.test/sign-in/tx",
                  });
                if (path.endsWith("/redeem"))
                  return sessionResponse({
                    restoreToken: "new-token",
                    session: { userName: "Current" },
                  });
                if (path.endsWith("/restore")) {
                  restores++;
                  if (!hold) return sessionResponse({ session: { userName: "Current" } });
                  if (stage === "request") {
                    arrived.resolve();
                    await release.promise;
                    if (lateFailure) throw new TypeError("obsolete network failure");
                    return sessionResponse({ session: { userName: "Older" } });
                  }
                  return new Response(
                    new ReadableStream<Uint8Array>(
                      {
                        async pull(controller) {
                          arrived.resolve();
                          await release.promise;
                          if (lateFailure) controller.error(new TypeError("obsolete body failure"));
                          else {
                            controller.enqueue(
                              new TextEncoder().encode(
                                stage === "session-body"
                                  ? oldBody
                                  : '{"error":{"code":"obsolete-outage"}}',
                              ),
                            );
                            controller.close();
                          }
                        },
                      },
                      { highWaterMark: 0 },
                    ),
                    { status: stage === "error-body" ? 503 : 200 },
                  );
                }
                sends++;
                assert.equal(
                  recovery,
                  true,
                  "an initial request must not be sent before restoration",
                );
                return Response.json(
                  { error: { code: "sign-in-required" } },
                  {
                    status: 401,
                    headers: { "tableau-service-error": "1" },
                  },
                );
              },
            },
            undefined,
            createService,
          );
          if (recovery) assert.equal(await service.restore(), true);
          hold = true;
          const outcomes: unknown[] = [];
          const observe = <T>(pending: Promise<T>) =>
            pending.then(
              (value) => {
                outcomes.push(value);
                return value;
              },
              (error: unknown) => {
                outcomes.push(error);
                return error;
              },
            );
          const requests = [
            observe(service.request("/v1/example")),
            observe(service.request("/v1/example")),
          ];
          await arrived.promise;
          const pending = service.restore();
          assert.equal(service.restore(), pending, "direct callers share the same attempt");
          const restored = observe(pending);
          service.signOut();
          await new Promise<void>((resolve) => setImmediate(resolve));
          const settledBeforeRelease = outcomes.length;
          assert.equal(service.signedIn, false);
          hold = false;
          if (replacement === "restore") assert.equal(await service.restore(), true);
          else await service.signIn();
          release.resolve();
          assert.equal(await restored, false);
          for (const outcome of await Promise.all(requests))
            assert.equal((outcome as { code: string }).code, "sign-in-required");
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(
            settledBeforeRelease,
            3,
            "all callers settle before old network work finishes",
          );
          assert.equal(service.signedIn, true);
          assert.equal(service.session?.userName, "Current");
          assert.equal(sends, recovery ? 2 : 0, "cancelled requests never send or replay");
          assert.equal(restores, 1 + Number(recovery) + Number(replacement === "restore"));
        });
      }
    }
  }
}
