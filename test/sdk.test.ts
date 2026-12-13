import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildSdk, SDK_BUDGET_BYTES } from "../scripts/build-sdk.ts";
import { createService } from "../src/sdk/index.ts";
import { restorableService, sessionResponse } from "./support/sdk.ts";

function completingWindow() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const popup = {
    closed: false,
    close() {
      this.closed = true;
    },
    location: {
      set href(_value: string) {
        queueMicrotask(() => {
          for (const listener of [...listeners])
            listener({
              origin: "https://service.test",
              source: popup,
              data: { type: "tableau-service:sign-in", transactionId: "tx", code: "completion" },
            } as unknown as MessageEvent);
        });
      },
    },
  };
  const window = {
    open: () => popup,
    addEventListener: (_name: string, listener: (event: MessageEvent) => void) =>
      listeners.add(listener),
    removeEventListener: (_name: string, listener: (event: MessageEvent) => void) =>
      listeners.delete(listener),
  } as unknown as Window;
  return { window, popup };
}

test("SDK restoration sends only its private redemption token and declaration, without cookies or redirects", async () => {
  const declaration = { appId: "a", attribution: { workbook: "Book" } };
  const service = await restorableService({
    origin: "https://service.test",
    ...declaration,
    fetch: async (url, init) => {
      assert.equal(String(url), "https://service.test/v1/session/restore");
      assert.equal(init?.method, "POST");
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).has("cookie"), false);
      assert.deepEqual(JSON.parse(String(init?.body)), {
        ...declaration,
        restoreToken: "fixture-restore-token",
      });
      return sessionResponse();
    },
  });
  assert.equal(await service.restore(), true);
  assert.equal("restoreToken" in service, false);
  assert.equal(JSON.stringify(service).includes("fixture-restore-token"), false);
});

test("restore denials clear page authority, expired tokens stop fetching, and admission can be rechecked", async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    let denied = false;
    const service = await restorableService({
      origin: "https://service.test",
      appId: "a",
      attribution: {},
      fetch: async () => {
        calls++;
        return denied ? new Response(null, { status }) : sessionResponse();
      },
    });
    assert.equal(await service.restore(), true);
    denied = true;
    assert.equal(await service.restore(), false);
    assert.equal(service.signedIn, false);
    assert.equal(service.session, undefined);
    denied = false;
    assert.equal(await service.restore(), status === 403);
    assert.equal(calls, status === 403 ? 3 : 2);
  }
});

test("malformed successful restores and transport failures never install partial sessions and allow retry", async () => {
  const invalid = { code: "session-response-invalid" };
  for (const [failure, expected] of [
    [() => new Response("not JSON"), invalid],
    [() => Response.json(null), invalid],
    [() => Response.json({ bearer: "b" }), invalid],
    [() => Response.json({ bearer: "", session: {} }), invalid],
    [
      () => Response.json({ bearer: "b", session: { kind: "app", appId: "a", identity: {} } }),
      invalid,
    ],
    [() => sessionResponse({ session: { appId: "other-app" } }), invalid],
    [
      () => Response.json({ error: { code: "admission-unavailable" } }, { status: 503 }),
      { code: "admission-unavailable", status: 503 },
    ],
    [
      () => {
        throw new TypeError("network unavailable");
      },
      { name: "TypeError", message: "network unavailable" },
    ],
  ] as const) {
    let fail = true;
    const service = await restorableService({
      origin: "https://service.test",
      appId: "a",
      attribution: {},
      fetch: async () => (fail ? failure() : sessionResponse()),
    });
    await assert.rejects(service.restore(), expected);
    assert.equal(service.signedIn, false);
    assert.equal(service.session, undefined);
    fail = false;
    assert.equal(await service.restore(), true);
  }
});

test("failed or malformed proof redemptions never install a bearer or restore capability", async () => {
  const invalid = { code: "session-response-invalid" };
  for (const [reply, expected] of [
    [() => new Response("not JSON"), invalid],
    [() => Response.json(null), invalid],
    [() => sessionResponse(), invalid],
    [() => Response.json({ bearer: "b", restoreToken: 7, session: {} }), invalid],
    [() => sessionResponse({ restoreToken: "new", session: { appId: "other-app" } }), invalid],
    [() => new Response(null, { status: 401 }), { code: "service-error", status: 401 }],
    [() => new Response(null, { status: 403 }), { code: "service-error", status: 403 }],
    [
      () => {
        throw new TypeError("network unavailable");
      },
      { name: "TypeError", message: "network unavailable" },
    ],
  ] as const) {
    const { window, popup } = completingWindow();
    let calls = 0;
    const service = createService({
      origin: "https://service.test",
      appId: "a",
      attribution: {},
      window,
      fetch: async (url, init) => {
        calls++;
        assert.equal(init?.credentials, "omit");
        assert.equal(init?.redirect, "error");
        if (String(url).endsWith("/redeem")) return reply();
        return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
      },
    });
    await assert.rejects(service.signIn(), expected);
    assert.equal(popup.closed, true);
    assert.equal(service.signedIn, false);
    assert.equal(service.session, undefined);
    assert.equal(await service.restore(), false);
    assert.equal(calls, 2);
  }
});

test("sign-out during proof redemption cannot install late credentials", async () => {
  const { window } = completingWindow();
  const sent = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const service = createService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    window,
    fetch: async (url) => {
      if (String(url).endsWith("/redeem")) {
        sent.resolve();
        return response.promise;
      }
      return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
    },
  });
  const pending = service.signIn();
  const rejected = assert.rejects(pending, { code: "sign-in-cancelled" });
  await sent.promise;
  service.signOut();
  response.resolve(sessionResponse({ restoreToken: "late" }));
  await rejected;
  assert.equal(service.signedIn, false);
  assert.equal(await service.restore(), false);
});

test("V27 the SDK bundles to one dependency-free module under 15 KB minified", async () => {
  const { file, bytes } = await buildSdk(mkdtempSync(join(tmpdir(), "tdas-sdk-")));
  assert.ok(bytes < SDK_BUDGET_BYTES, `${bytes} bytes`);
  assert.equal(SDK_BUDGET_BYTES, 15 * 1024);
  const source = readFileSync(file, "utf8");
  assert.doesNotMatch(source, /\bimport\s*[\s{*"']/);
  assert.match(source, /export\s*\{/);
  const sdk = await import(file);
  assert.equal(typeof sdk.createService, "function");
  assert.equal(typeof sdk.ServiceError, "function");
});

test("the SDK resends only after the service's own sign-in-required, never after another 401", async () => {
  const calls: string[] = [];
  let answer: () => Response = () => new Response("{}");
  const marked = (code: string) =>
    new Response(JSON.stringify({ error: { code, message: code } }), {
      status: 401,
      headers: { "content-type": "application/json", "tableau-service-error": "1" },
    });
  const fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path === "/v1/session/restore")
      return sessionResponse({
        bearer: `b-${calls.length}`,
        session: { identity: {}, appId: "a", attribution: {}, expiresAt: "2999-01-01T00:00:00Z" },
      });
    return answer();
  }) as typeof globalThis.fetch;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch,
  });
  assert.equal(await service.restore(), true);
  const native = () => service.fetch("files", "/charge", { method: "POST", body: "once" });

  // A marked 401 that is not sign-in-required comes back once, with no restore.
  answer = () => marked("tableau-sign-in-denied");
  calls.length = 0;
  await assert.rejects(native(), { code: "tableau-sign-in-denied" });
  assert.deepEqual(calls, ["/v1/native/files/charge"]);

  // An unmarked 401 is the provider's and is returned as is.
  answer = () => new Response("no", { status: 401 });
  calls.length = 0;
  assert.equal((await native()).status, 401);
  assert.deepEqual(calls, ["/v1/native/files/charge"]);

  // The service's own sign-in-required restores and resends once.
  let first = true;
  answer = () => {
    if (!first) return new Response("ok");
    first = false;
    return marked("sign-in-required");
  };
  calls.length = 0;
  assert.equal(await (await native()).text(), "ok");
  assert.deepEqual(calls, [
    "/v1/native/files/charge",
    "/v1/session/restore",
    "/v1/native/files/charge",
  ]);
});

test("session recovery never resends a prepared action under a different viewer identity", async () => {
  const original = { deploymentId: "cloud", siteId: "site-a", userId: "user-a" };
  for (const changed of [
    { ...original, deploymentId: "other" },
    { ...original, siteId: "other" },
    { ...original, userId: "other" },
  ]) {
    let restores = 0;
    let writes = 0;
    const service = await restorableService({
      origin: "https://service.test",
      appId: "a",
      attribution: {},
      fetch: (async (url) => {
        if (String(url).endsWith("/restore"))
          return sessionResponse({
            bearer: "b",
            session: { identity: restores++ ? changed : original },
          });
        writes++;
        return Response.json(
          { error: { code: "sign-in-required" } },
          { status: 401, headers: { "tableau-service-error": "1" } },
        );
      }) as typeof fetch,
    });
    await service.restore();
    await assert.rejects(
      service.fetch("personal", "/write", { method: "POST", body: "prepared" }),
      { code: "viewer-changed", upstream: "not-sent" },
    );
    assert.equal(writes, 1);
    assert.deepEqual(service.session?.identity, changed);
  }
});

test("a request pending at sign-out cannot restore or resend after a late service rejection", async () => {
  for (const explicitlyRestore of [false, true]) {
    const response = Promise.withResolvers<Response>();
    let sends = 0;
    let restores = 0;
    const service = await restorableService({
      origin: "https://service.test",
      appId: "a",
      attribution: {},
      fetch: async (url) => {
        if (String(url).endsWith("/restore"))
          return sessionResponse({
            bearer: String(++restores),
            session: { identity: { userId: "u" } },
          });
        return ++sends === 1 ? response.promise : Response.json({});
      },
    });
    await service.restore();
    const pending = service.request("/action", { method: "POST", body: "once" });
    assert.equal(sends, 1);
    service.signOut();
    if (explicitlyRestore) assert.equal(await service.restore(), true);
    response.resolve(
      Response.json(
        { error: { code: "sign-in-required" } },
        {
          status: 401,
          headers: { "tableau-service-error": "1" },
        },
      ),
    );
    await assert.rejects(pending, { code: "sign-in-required" });
    assert.equal(restores, explicitlyRestore ? 2 : 1);
    assert.equal(sends, 1);
    assert.equal(service.signedIn, explicitlyRestore);
  }
});

test("native fetch preserves the spelling of a custom HTTP method", async () => {
  let method: string | undefined;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: async (url, init) => {
      if (String(url).endsWith("/restore")) return sessionResponse({ bearer: "b", session: {} });
      method = new Request(url, init).method;
      return Response.json({});
    },
  });
  await service.fetch("example", "/resource", { method: "CustomVerb" });
  assert.equal(method, "CustomVerb");
});

test("optional malformed attribution and a failed restore do not poison later restores", async () => {
  const { readAttribution } = await import("../src/sdk/index.ts");
  assert.deepEqual(readAttribution("https://tableau.test/#/site/sales/views/Bad%/Sheet"), {
    siteContentUrl: "sales",
    view: "Sheet",
  });
  let calls = 0;
  let failDeclaration = true;
  const window = {
    get location() {
      if (failDeclaration) throw new Error("unavailable location");
      return { href: "https://tableau.test/views/Good/Sheet" };
    },
    document: { referrer: "" },
  } as unknown as Window;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    window,
    fetch: (async () => {
      calls++;
      return sessionResponse({ bearer: "b", session: {} });
    }) as typeof fetch,
  });
  await assert.rejects(service.restore(), /unavailable location/);
  assert.equal(calls, 0);
  failDeclaration = false;
  assert.equal(await service.restore(), true);
  assert.equal(calls, 1);
});

test("sign-out invalidates an older restore without disrupting a newer attempt", async () => {
  const old = Promise.withResolvers<Response>();
  const newer = Promise.withResolvers<Response>();
  let calls = 0;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: (() => (++calls === 1 ? old.promise : newer.promise)) as typeof fetch,
  });
  const pending = service.restore();
  await Promise.resolve();
  service.signOut();
  assert.equal(service.signedIn, false);
  const next = service.restore();
  await Promise.resolve();
  old.resolve(sessionResponse({ bearer: "old", session: { userName: "old" } }));
  assert.equal(await pending, false);
  assert.equal(service.signedIn, false);
  const shared = service.restore();
  assert.equal(shared, next);
  newer.resolve(sessionResponse({ bearer: "new", session: { userName: "new" } }));
  assert.equal(await next, true);
  assert.equal(service.session?.userName, "new");
  assert.equal(calls, 2);
});

test("a late older restore success or denial cannot replace a newer session", async () => {
  for (const stale of [
    sessionResponse({ bearer: "old", session: { userName: "old" } }),
    new Response(null, { status: 401 }),
  ]) {
    const delayed = Promise.withResolvers<Response>();
    let calls = 0;
    const service = await restorableService({
      origin: "https://service.test",
      appId: "a",
      attribution: {},
      fetch: (() =>
        ++calls === 1
          ? delayed.promise
          : Promise.resolve(
              sessionResponse({ bearer: "new", session: { userName: "new" } }),
            )) as typeof fetch,
    });
    const pending = service.restore();
    await Promise.resolve();
    service.signOut();
    assert.equal(await service.restore(), true);
    delayed.resolve(stale);
    assert.equal(await pending, false);
    assert.equal(service.signedIn, true);
    assert.equal(service.session?.userName, "new");
  }
});

test("public service requests validate destination before restore or bearer attachment", async () => {
  const { createService } = await import("../src/sdk/index.ts");
  let calls = 0;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: (async () => {
      calls++;
      throw new Error("unexpected fetch");
    }) as typeof fetch,
  });
  await assert.rejects(service.request("relative-path"), { code: "invalid-path" });
  assert.equal(calls, 0);
  assert.throws(() => createService({ origin: "file:///service", appId: "a" }), {
    code: "invalid-options",
  });
});

test("automatic recovery requires service-owned rejection metadata at every request entry point", async () => {
  for (const entry of ["request", "capability", "definitions"] as const) {
    for (const marked of [false, true]) {
      let restores = 0;
      let sends = 0;
      const service = await restorableService({
        origin: "https://service.test",
        appId: "a",
        attribution: {},
        fetch: (async (url) => {
          if (String(url).endsWith("/restore")) {
            restores++;
            return sessionResponse({
              bearer: "b",
              session: { identity: { deploymentId: "d", siteId: "s", userId: "u" } },
            });
          }
          if (++sends === 1)
            return Response.json(
              { error: { code: "sign-in-required" } },
              { status: 401, headers: marked ? { "tableau-service-error": "1" } : {} },
            );
          return Response.json({ result: true, definitions: [] });
        }) as typeof fetch,
      });
      await service.restore();
      const invoke = () =>
        entry === "request"
          ? service.request("/v1/native/fixture/write", { method: "POST", body: "prepared" })
          : entry === "capability"
            ? service.capability("fixture", "test.read", {})
            : service.definitions();
      if (marked) await invoke();
      else await assert.rejects(invoke(), { code: "sign-in-required" });
      assert.equal(sends, marked ? 2 : 1);
      assert.equal(restores, marked ? 2 : 1);
    }
  }
});

test("Job polling removes delay listeners and passes cancellation into its in-flight GET", async () => {
  const controller = new AbortController();
  let polls = 0;
  let block = false;
  const started = Promise.withResolvers<void>();
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: (async (url, init) => {
      if (String(url).endsWith("/restore")) return sessionResponse({ bearer: "b", session: {} });
      assert.equal(init?.signal?.aborted, false);
      if (block) {
        started.resolve();
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          }),
        );
      }
      return Response.json({ job: { state: ++polls === 4 ? "succeeded" : "running" } });
    }) as typeof fetch,
  });
  await service.jobs.wait("job", { intervalMs: 1, signal: controller.signal });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  block = true;
  const pending = service.jobs.wait("job", { intervalMs: 1, signal: controller.signal });
  await started.promise;
  controller.abort(new Error("cancelled polling"));
  await assert.rejects(pending, /cancelled polling/);
});

test("closing a reconnect popup rejects even when the old account remains connected", async () => {
  const popup = { closed: true, location: { href: "" } };
  const events = new EventTarget();
  let definitionReads = 0;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    window: {
      open: () => popup,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    } as unknown as Window,
    fetch: (async (url) => {
      if (String(url).endsWith("/restore")) return sessionResponse({ bearer: "b", session: {} });
      if (String(url).endsWith("/connect"))
        return Response.json({ transactionId: "tx", url: "https://service.test/connect" });
      definitionReads++;
      return Response.json({ definitions: [{ id: "personal", status: "connected" }] });
    }) as typeof fetch,
  });
  await assert.rejects(service.connect("personal"), { code: "popup-closed" });
  assert.equal(definitionReads, 0);
});

test("event callback failures dispose the old reader and terminate without reconnecting", async () => {
  let streams = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: event\ndata: {"id":"one"}\n\n'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const ended = Promise.withResolvers<{ reason: string; code?: string }>();
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: (async (url) => {
      if (String(url).endsWith("/restore")) return sessionResponse({ bearer: "b", session: {} });
      streams++;
      return new Response(body);
    }) as typeof fetch,
  });
  const subscription = service.events.subscribe(
    ["fixture"],
    () => {
      throw new Error("app failed");
    },
    {
      onEnd(reason, error) {
        ended.resolve({ reason, ...(error ? { code: error.code } : {}) });
      },
    },
  );
  assert.deepEqual(await ended.promise, {
    reason: "event-callback-failed",
    code: "event-callback-failed",
  });
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  assert.equal(streams, 1);
  subscription.close();
});

test("event subscriptions await callbacks and dispose pending work on failure or cancellation", {
  timeout: 10_000,
}, async (t) => {
  const { file } = await buildSdk(mkdtempSync(join(tmpdir(), "tdas-sdk-callbacks-")));
  const bundled = (await import(file)).createService as typeof createService;
  for (const [label, factory] of [
    ["source", createService],
    ["bundle", bundled],
  ] as const) {
    const fixture = async (frames: string) => {
      let cancelled = 0;
      let streams = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(frames));
        },
        cancel() {
          cancelled++;
        },
      });
      const service = await restorableService(
        {
          origin: "https://service.test",
          appId: "a",
          attribution: {},
          fetch: async (url) => {
            if (String(url).endsWith("/restore")) return sessionResponse();
            streams++;
            return new Response(body);
          },
        },
        undefined,
        factory,
      );
      await service.restore();
      return { service, body, cancelled: () => cancelled, streams: () => streams };
    };
    const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    for (const kind of ["event", "possible-loss"] as const) {
      await t.test(`${label}: rejected async ${kind} stops buffered delivery`, async () => {
        const app = await fixture(
          `event: ${kind}\ndata: {"id":"first","reason":"stream-start"}\n\nevent: event\ndata: {"id":"later"}\n\n`,
        );
        const pending = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        const ended = Promise.withResolvers<{ reason: string; code?: string }>();
        const delivered: string[] = [];
        const callback = () => {
          started.resolve();
          return pending.promise;
        };
        const subscription = app.service.events.subscribe(
          [],
          (event) =>
            kind === "event" && event.id === "first" ? callback() : delivered.push(event.id),
          {
            ...(kind === "possible-loss" ? { onLoss: callback } : {}),
            onEnd(reason, error) {
              assert.equal(app.cancelled(), 1);
              assert.equal(app.body.locked, false);
              ended.resolve({ reason, ...(error ? { code: error.code } : {}) });
            },
          },
        );
        try {
          await started.promise;
          await turn();
          assert.deepEqual(delivered, [], "later frames wait for the callback");
          pending.reject(new Error("refresh failed"));
          assert.deepEqual(await ended.promise, {
            reason: "event-callback-failed",
            code: "event-callback-failed",
          });
          await turn();
          assert.deepEqual(delivered, []);
          assert.equal(app.streams(), 1);
        } finally {
          pending.resolve();
          subscription.close();
        }
      });
    }
    for (const kind of ["event", "possible-loss"] as const) {
      await t.test(
        `${label}: successful async ${kind} precedes later events and service end`,
        async () => {
          const app = await fixture(
            `event: ${kind}\ndata: {"id":"first","reason":"stream-start"}\n\nevent: event\ndata: {"id":"one"}\n\nevent: event\ndata: {"id":"two"}\n\nevent: end\ndata: {"reason":"service-stopping"}\n\n`,
          );
          const pending = Promise.withResolvers<void>();
          const started = Promise.withResolvers<void>();
          const ended = Promise.withResolvers<string>();
          const delivered: string[] = [];
          const callback = async () => {
            started.resolve();
            await pending.promise;
            delivered.push("finished");
          };
          const subscription = app.service.events.subscribe(
            [],
            (event) =>
              kind === "event" && event.id === "first" ? callback() : delivered.push(event.id),
            {
              ...(kind === "possible-loss" ? { onLoss: callback } : {}),
              onEnd: ended.resolve,
            },
          );
          try {
            await started.promise;
            await turn();
            assert.deepEqual(delivered, []);
            pending.resolve();
            assert.equal(await ended.promise, "service-stopping");
            assert.deepEqual(delivered, ["finished", "one", "two"]);
            assert.equal(app.cancelled(), 1);
            assert.equal(app.body.locked, false);
            assert.equal(app.streams(), 1);
          } finally {
            pending.resolve();
            subscription.close();
          }
        },
      );
    }
    for (const kind of ["event", "possible-loss"] as const) {
      for (const action of ["close", "sign-out"] as const) {
        await t.test(
          `${label}: ${action} releases the reader while async ${kind} is pending`,
          async () => {
            const app = await fixture(
              `event: ${kind}\ndata: {"id":"first","reason":"stream-start"}\n\nevent: event\ndata: {"id":"later"}\n\n`,
            );
            const pending = Promise.withResolvers<void>();
            const started = Promise.withResolvers<void>();
            const delivered: string[] = [];
            const endings: string[] = [];
            const callback = () => {
              delivered.push("first");
              started.resolve();
              return pending.promise;
            };
            const subscription = app.service.events.subscribe(
              [],
              (event) =>
                kind === "event" && event.id === "first" ? callback() : delivered.push(event.id),
              {
                ...(kind === "possible-loss" ? { onLoss: callback } : {}),
                onEnd: (reason) => endings.push(reason),
              },
            );
            try {
              await started.promise;
              if (action === "close") subscription.close();
              else app.service.signOut();
              await turn();
              assert.equal(app.cancelled(), 1);
              assert.equal(app.body.locked, false, "cancellation does not await app work");
              assert.deepEqual(delivered, ["first"]);
              assert.deepEqual(endings, action === "close" ? [] : ["sign-in-required"]);
              pending.reject(new Error("late app failure"));
              await turn();
              assert.deepEqual(endings, action === "close" ? [] : ["sign-in-required"]);
              assert.equal(app.streams(), 1);
            } finally {
              pending.resolve();
              subscription.close();
            }
          },
        );
      }
    }
  }
});

test("event reconnect backoff survives interrupted responses and resets after healthy traffic", async (t) => {
  const { file } = await buildSdk(mkdtempSync(join(tmpdir(), "tdas-sdk-reconnect-")));
  const bundled = (await import(file)).createService as typeof createService;
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const opening = 'event: possible-loss\ndata: {"reason":"stream-start"}\n\n';
  const encoder = new TextEncoder();
  for (const [label, factory] of [
    ["source", createService],
    ["bundle", bundled],
  ] as const) {
    for (const failure of [
      "empty",
      "opening-only",
      "interrupted",
      "unavailable",
      "buffered-callback",
      "buffered-callback-chunks",
    ] as const) {
      await t.test(`${label}: ${failure}`, async (t) => {
        const bufferedCallback = failure.startsWith("buffered-callback");
        let bufferedBody: ReadableStream<Uint8Array> | undefined;
        let streams = 0;
        let healthy = false;
        let delayed: Promise<Response> | undefined;
        let live!: ReadableStreamDefaultController<Uint8Array>;
        const bodies: ReadableStream<Uint8Array>[] = [];
        const delivered: string[] = [];
        const ended: string[] = [];
        const losses: string[] = [];
        const callback = Promise.withResolvers<void>();
        const service = await restorableService(
          {
            origin: "https://service.test",
            appId: "a",
            attribution: {},
            fetch: async (url) => {
              if (String(url).endsWith("/restore")) return sessionResponse();
              streams++;
              if (delayed) return delayed;
              if (healthy) {
                const body = new ReadableStream<Uint8Array>({
                  start(controller) {
                    live = controller;
                    controller.enqueue(encoder.encode(opening));
                  },
                });
                bodies.push(body);
                return new Response(body);
              }
              if (bufferedCallback) {
                const chunks =
                  streams === 3
                    ? [opening, 'event: possible-loss\ndata: {"reason":"fan-out-unavailable"}\n\n']
                    : [];
                const body = new ReadableStream<Uint8Array>({
                  start(controller) {
                    for (const chunk of failure === "buffered-callback"
                      ? [chunks.join("")]
                      : chunks)
                      controller.enqueue(encoder.encode(chunk));
                    controller.close();
                  },
                });
                if (streams === 3) bufferedBody = body;
                return new Response(body);
              }
              if (failure === "unavailable") return new Response(null, { status: 503 });
              if (failure !== "interrupted")
                return new Response(failure === "empty" ? "" : opening);
              let started = false;
              const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (started) controller.error(new TypeError("stream interrupted"));
                  else {
                    started = true;
                    controller.enqueue(encoder.encode(`${opening}event: event\ndata: {`));
                  }
                },
              });
              bodies.push(body);
              return new Response(body);
            },
          },
          undefined,
          factory,
        );
        await service.restore();
        t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
        const subscription = service.events.subscribe(
          ["fixture"],
          (event) => delivered.push(event.id),
          {
            onEnd: (reason) => ended.push(reason),
            onLoss: (reason) => {
              losses.push(reason);
              if (bufferedCallback && streams === 3 && reason === "stream-start")
                return callback.promise;
            },
          },
        );
        const retryAfter = async (delay: number) => {
          const before = streams;
          t.mock.timers.tick(delay - 1);
          await turn();
          assert.equal(streams, before, `no reconnect before ${delay}ms`);
          t.mock.timers.tick(1);
          await turn();
          assert.equal(streams, before + 1, `reconnect after ${delay}ms`);
          assert.ok(
            bodies.every((body) => !body.locked),
            "failed readers are released",
          );
        };
        try {
          await turn();
          assert.equal(streams, 1);
          for (const delay of [1_000, 2_000, 5_000, 10_000, 30_000, 30_000]) {
            await retryAfter(delay);
            if (bufferedCallback && delay === 2_000) {
              assert.deepEqual(losses, ["stream-start"]);
              t.mock.timers.tick(25_000);
              await turn();
              assert.equal(streams, 3, "reconnect waits for the callback");
              assert.deepEqual(losses, ["stream-start"], "buffered frames wait for the callback");
              callback.resolve();
              await turn();
              assert.deepEqual(losses, ["stream-start", "fan-out-unavailable"]);
              assert.equal(bufferedBody?.locked, false, "buffered reader is released");
            }
          }

          const headers = Promise.withResolvers<Response>();
          delayed = headers.promise;
          await retryAfter(30_000);
          t.mock.timers.tick(60_000);
          await turn();
          headers.resolve(new Response(opening));
          delayed = undefined;
          await turn();
          await retryAfter(30_000);

          healthy = true;
          t.mock.timers.tick(30_000);
          await turn();
          const recoveredStreams = streams;
          live.enqueue(encoder.encode('event: event\ndata: {"id":"recovered"}\n\n'));
          await turn();
          assert.deepEqual(delivered, ["recovered"]);
          t.mock.timers.tick(25_000);
          live.enqueue(encoder.encode(": keep-alive\n\n"));
          await turn();
          assert.equal(streams, recoveredStreams, "healthy stream remains open");
          healthy = false;
          live.error(new TypeError("later interruption"));
          await turn();
          await retryAfter(1_000);
          await retryAfter(2_000);
          if (failure === "empty" || failure === "interrupted") subscription.close();
          else service.signOut();
          const stoppedStreams = streams;
          t.mock.timers.tick(60_000);
          await turn();
          assert.equal(streams, stoppedStreams, "cancellation stops pending reconnects");
          assert.deepEqual(
            ended,
            failure === "empty" || failure === "interrupted" ? [] : ["sign-in-required"],
          );
        } finally {
          subscription.close();
        }
      });
    }
  }
});

test("native metadata protocol failures cancel the carrier without replay", async () => {
  let sends = 0,
    cancelled = false;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: (async (url) => {
      if (String(url).endsWith("/restore")) return sessionResponse({ bearer: "b", session: {} });
      sends++;
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        {
          headers: {
            "Tableau-Service-Native-Metadata": "invalid",
            "Tableau-Service-Native-Origin": "provider",
          },
        },
      );
    }) as typeof fetch,
  });
  await assert.rejects(service.fetch("fixture", "/read"), { code: "native-protocol-error" });
  assert.equal(sends, 1);
  assert.equal(cancelled, true);
});

test("Job waiters cancel independently during initial and expired-session shared restoration", async () => {
  const { ServiceError } = await import("../src/sdk/index.ts");
  for (const recovery of [false, true])
    for (const denied of [false, true]) {
      const delayed = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      const firstController = new AbortController();
      const secondController = new AbortController();
      const reason = new Error("cancel this waiter only");
      const identity = { deploymentId: "d", siteId: "s", userId: "u" };
      const issued = () => sessionResponse({ bearer: "b", session: { identity } });
      let restores = 0;
      let renewed = !recovery;
      const reads = { first: 0, second: 0 };
      const service = await restorableService({
        origin: "https://service.test",
        appId: "a",
        attribution: {},
        fetch: (async (url, init) => {
          if (String(url).endsWith("/restore")) {
            restores++;
            assert.equal(init?.signal, undefined, "a shared restore is not owned by either waiter");
            if (recovery && restores === 1) return issued();
            started.resolve();
            return delayed.promise;
          }
          const id = String(url).endsWith("/first") ? "first" : "second";
          reads[id]++;
          if (!renewed)
            return Response.json(
              { error: { code: "sign-in-required" } },
              { status: 401, headers: { "tableau-service-error": "1" } },
            );
          return Response.json({ job: { state: "succeeded" } });
        }) as typeof fetch,
      });
      if (recovery) await service.restore();
      const first = service.jobs.wait("first", { signal: firstController.signal });
      const second = service.jobs.wait("second", { signal: secondController.signal });
      const firstOutcome = first.then(
        () => ({ error: undefined }),
        (error: unknown) => ({ error }),
      );
      const secondOutcome = second.then(
        (job) => ({ job }),
        (error: unknown) => ({ error }),
      );
      await started.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      firstController.abort(reason);
      const early = await Promise.race([
        firstOutcome,
        new Promise<undefined>((resolve) => setImmediate(resolve, undefined)),
      ]);
      const listenersAfterAbort = getEventListeners(firstController.signal, "abort").length;
      renewed = true;
      delayed.resolve(denied ? new Response(null, { status: 401 }) : issued());
      const [cancelled, survivor] = await Promise.all([firstOutcome, secondOutcome]);
      assert.equal(early?.error, reason, "cancellation settles before shared restoration finishes");
      assert.equal(
        cancelled.error,
        reason,
        "later restore success/denial cannot replace the abort reason",
      );
      assert.equal(listenersAfterAbort, 0);
      assert.equal(
        reads.first,
        recovery ? 1 : 0,
        "the aborted waiter never sends or replays a polling GET",
      );
      assert.equal(reads.second, denied ? (recovery ? 1 : 0) : recovery ? 2 : 1);
      assert.equal(restores, recovery ? 2 : 1, "both callers shared one recovery attempt");
      assert.equal(secondController.signal.aborted, false);
      assert.equal(getEventListeners(secondController.signal, "abort").length, 0);
      if (denied) {
        assert.ok("error" in survivor && survivor.error instanceof ServiceError);
        assert.equal(survivor.error.code, "sign-in-required");
      } else {
        assert.ok("job" in survivor);
        assert.equal(survivor.job.state, "succeeded");
        assert.equal(service.signedIn, true);
      }
    }
});

async function interactiveRestoreRace(restoreFirst: boolean, status: 200 | 401) {
  const listening = Promise.withResolvers<void>();
  const restoring = Promise.withResolvers<void>();
  const redeeming = Promise.withResolvers<void>();
  const restoreReply = Promise.withResolvers<Response>();
  const redeemReply = Promise.withResolvers<Response>();
  let message: ((event: MessageEvent) => void) | undefined;
  const popup = {
    closed: false,
    location: {
      set href(_url: string) {
        listening.resolve();
      },
    },
    close() {
      this.closed = true;
    },
  };
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    window: {
      open: () => popup,
      addEventListener: (_name: string, listener: (event: MessageEvent) => void) => {
        message = listener;
      },
      removeEventListener: () => {
        message = undefined;
      },
    } as unknown as Window,
    fetch: (async (url) => {
      if (String(url).endsWith("/restore")) {
        restoring.resolve();
        return restoreReply.promise;
      }
      if (String(url).endsWith("/redeem")) {
        redeeming.resolve();
        return redeemReply.promise;
      }
      return Response.json({ transactionId: "tx", url: "https://service.test/sign-in/tx" });
    }) as typeof fetch,
  });
  const signIn = service.signIn().then(
    (session) => ({ session }),
    (error: unknown) => ({ error }),
  );
  await listening.promise;
  const restored = service.restore();
  await restoring.promise;
  const reply = () =>
    status === 401
      ? new Response(null, { status })
      : sessionResponse({ bearer: "old", session: { userName: "restored" } });
  let restoreResult: boolean;
  if (restoreFirst) {
    restoreReply.resolve(reply());
    restoreResult = await restored;
  }
  message!({
    origin: "https://service.test",
    source: popup,
    data: { type: "tableau-service:sign-in", transactionId: "tx", code: "completion" },
  } as unknown as MessageEvent);
  await redeeming.promise;
  redeemReply.resolve(
    sessionResponse({
      bearer: "interactive",
      restoreToken: "interactive-token",
      session: { userName: "interactive" },
    }),
  );
  const result = await signIn;
  if (!restoreFirst) {
    restoreReply.resolve(reply());
    restoreResult = await restored;
  }
  return { service, result, restoreResult: restoreResult!, popupClosed: popup.closed };
}

test("restore denial does not cancel an interactive sign-in already in progress", async () => {
  const { service, result, restoreResult, popupClosed } = await interactiveRestoreRace(true, 401);
  assert.equal(restoreResult, false);
  assert.ok("session" in result);
  assert.equal(result.session.userName, "interactive");
  assert.equal(service.session?.userName, "interactive");
  assert.equal(popupClosed, true);
});

test("successful popup redemption supersedes earlier restore success or denial", async () => {
  for (const status of [200, 401] as const) {
    const { service, result, restoreResult } = await interactiveRestoreRace(false, status);
    assert.ok("session" in result);
    assert.equal(restoreResult, false);
    assert.equal(service.session?.userName, "interactive");
    assert.equal(service.signedIn, true);
  }
});

test("superseded popups cannot issue late redemptions or replace a newer private restore token", async () => {
  for (const inFlight of [false, true]) {
    const listeners = new Set<(event: MessageEvent) => void>();
    const popups: { closed: boolean; location: { href: string }; close(): void }[] = [];
    const navigated: Promise<void>[] = [];
    const oldReply = Promise.withResolvers<void>();
    const oldSent = Promise.withResolvers<void>();
    const calls: string[] = [];
    let started = 0;
    const service = await restorableService({
      origin: "https://service.test",
      appId: "a",
      attribution: {},
      window: {
        open: () => {
          const ready = Promise.withResolvers<void>();
          navigated.push(ready.promise);
          const popup = {
            closed: false,
            location: {
              set href(_url: string) {
                ready.resolve();
              },
            },
            close() {
              this.closed = true;
            },
          };
          popups.push(popup);
          return popup;
        },
        addEventListener: (_name: string, listener: (event: MessageEvent) => void) =>
          listeners.add(listener),
        removeEventListener: (_name: string, listener: (event: MessageEvent) => void) =>
          listeners.delete(listener),
      } as unknown as Window,
      fetch: (async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/restore")) {
          assert.equal(JSON.parse(String(init?.body)).restoreToken, "new-token");
          return sessionResponse({ bearer: "new", session: { userName: "new" } });
        }
        if (path.endsWith("/redeem")) {
          const id = path.split("/").at(-2)!;
          calls.push(id);
          if (id === "old") {
            oldSent.resolve();
            await oldReply.promise;
          }
          return sessionResponse({
            bearer: id,
            restoreToken: `${id}-token`,
            session: { userName: id },
          });
        }
        const id = started++ === 0 ? "old" : "new";
        return Response.json({ transactionId: id, url: `https://service.test/sign-in/${id}` });
      }) as typeof fetch,
    });
    const complete = (index: number, id: string) => {
      for (const listener of [...listeners])
        listener({
          origin: "https://service.test",
          source: popups[index],
          data: { type: "tableau-service:sign-in", transactionId: id, code: id },
        } as unknown as MessageEvent);
    };
    const old = service.signIn().catch((error: unknown) => error);
    await navigated[0]!;
    if (inFlight) {
      complete(0, "old");
      await oldSent.promise;
    }
    const current = service.signIn();
    await navigated[1]!;
    assert.equal(popups[0]?.closed, true);
    complete(1, "new");
    assert.equal((await current).userName, "new");
    assert.deepEqual(calls, inFlight ? ["old", "new"] : ["new"]);
    oldReply.resolve();
    complete(0, "old");
    assert.equal(((await old) as { code: string }).code, "sign-in-cancelled");
    assert.deepEqual(calls, inFlight ? ["old", "new"] : ["new"]);
    service.signOut();
    assert.equal(await service.restore(), true);
    assert.equal(service.session?.userName, "new");
  }
});

test("sign-out stops a delayed Job poll without restoring the page", async () => {
  let restores = 0;
  let polls = 0;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: async (url) => {
      if (String(url).endsWith("/restore")) {
        restores++;
        return sessionResponse({ bearer: "b", session: {} });
      }
      polls++;
      return Response.json({ job: { state: "running" } });
    },
  });
  await service.restore();
  const waiting = service.jobs.wait("job", { intervalMs: 20, signal: AbortSignal.timeout(100) });
  const stopped = assert.rejects(waiting, { code: "sign-in-required" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  service.signOut();
  await stopped;
  assert.equal(service.signedIn, false);
  assert.equal(polls, 1);
  assert.equal(restores, 1);
  assert.equal(await service.restore(), true);
});

test("sign-out stops an event reconnect scheduled before sign-out", async () => {
  let restores = 0;
  let streams = 0;
  const ended = Promise.withResolvers<string>();
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: async (url) => {
      if (String(url).endsWith("/restore")) {
        restores++;
        return sessionResponse({ bearer: "b", session: {} });
      }
      streams++;
      return new Response("");
    },
  });
  await service.restore();
  const sub = service.events.subscribe([], () => {}, { onEnd: ended.resolve });
  await new Promise((resolve) => setTimeout(resolve, 10));
  service.signOut();
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  sub.close();
  assert.equal(service.signedIn, false);
  assert.equal(restores, 1);
  assert.equal(streams, 1);
  assert.equal(await ended.promise, "sign-in-required");
});

test("a new interactive sign-in disposes an already open event reader", async () => {
  let cancelled = false;
  let delivered = 0;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    },
    cancel() {
      cancelled = true;
    },
  });
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    window: {
      open: () => ({ closed: false, close() {}, location: {} }),
      addEventListener() {},
      removeEventListener() {},
    } as unknown as Window,
    fetch: async (url) => {
      if (String(url).endsWith("/restore")) return sessionResponse({ bearer: "b", session: {} });
      if (String(url).endsWith("/v1/app-sign-ins")) throw new Error("popup setup failed");
      return new Response(body);
    },
  });
  await service.restore();
  const sub = service.events.subscribe([], () => {
    delivered++;
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(service.signIn(), /popup setup failed/);
  if (!cancelled) stream.enqueue(new TextEncoder().encode('event: event\ndata: {"id":"old"}\n\n'));
  await new Promise((resolve) => setTimeout(resolve, 5));
  sub.close();
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  assert.equal(delivered, 0);
});

test("sign-out publishes its cleared state before reentrant subscription end callbacks", async () => {
  let streams = 0;
  let callbackSignedIn: boolean | undefined;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: async (url) => {
      if (String(url).endsWith("/restore"))
        return sessionResponse({ bearer: "a", session: { userName: "A" } });
      streams++;
      return new Response(new ReadableStream());
    },
  });
  await service.restore();
  let retry: { close(): void } | undefined;
  service.events.subscribe([], () => {}, {
    onEnd: () => {
      callbackSignedIn = service.signedIn;
      if (service.signedIn) retry = service.events.subscribe([], () => {});
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  service.signOut();
  await new Promise((resolve) => setTimeout(resolve, 5));
  retry?.close();
  assert.equal(callbackSignedIn, false);
  assert.equal(streams, 1);
  assert.equal(await service.restore(), true);
  const ended = Promise.withResolvers<string>();
  service.events.subscribe([], () => {}, { onEnd: ended.resolve });
  await new Promise((resolve) => setTimeout(resolve, 5));
  service.signOut();
  assert.equal(await ended.promise, "sign-in-required");
});

test("successful popup redemption stops interim polls and streams before new-viewer work", async () => {
  const navigated = Promise.withResolvers<void>();
  const popup = {
    closed: false,
    location: {
      set href(_url: string) {
        navigated.resolve();
      },
    },
    close() {
      this.closed = true;
    },
  };
  let message!: (event: MessageEvent) => void;
  let cancelled = false;
  let delivered = 0;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    },
    cancel() {
      cancelled = true;
    },
  });
  const pollingViewers: string[] = [];
  let switched = false;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    window: {
      open: () => popup,
      addEventListener: (_: string, listener: (event: MessageEvent) => void) => {
        message = listener;
      },
      removeEventListener() {},
    } as unknown as Window,
    fetch: async (url, init) => {
      if (String(url).endsWith("/restore"))
        return sessionResponse({ bearer: "A", session: { userName: "A" } });
      if (String(url).endsWith("/redeem")) {
        switched = true;
        return sessionResponse({
          bearer: "B",
          restoreToken: "B-token",
          session: { userName: "B" },
        });
      }
      if (String(url).endsWith("/v1/app-sign-ins"))
        return Response.json({ transactionId: "tx", url: "https://service.test/sign-in" });
      if (String(url).includes("/jobs/")) {
        pollingViewers.push(new Headers(init?.headers).get("Tableau-Service-Authorization")!);
        return Response.json({ job: { state: switched ? "succeeded" : "running" } });
      }
      return new Response(switched ? "" : body);
    },
  });
  await service.restore();
  const signingIn = service.signIn();
  await navigated.promise;
  const waiting = service.jobs.wait("old", { intervalMs: 30, signal: AbortSignal.timeout(500) });
  const stopped = assert.rejects(waiting, { code: "sign-in-required" });
  const subscription = service.events.subscribe([], () => {
    delivered++;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  message({
    origin: "https://service.test",
    source: popup,
    data: { type: "tableau-service:sign-in", transactionId: "tx", code: "complete" },
  } as unknown as MessageEvent);
  assert.equal((await signingIn).userName, "B");
  if (!cancelled) stream.enqueue(new TextEncoder().encode('event: event\ndata: {"id":"old"}\n\n'));
  await stopped;
  await new Promise((resolve) => setTimeout(resolve, 5));
  subscription.close();
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  assert.equal(delivered, 0);
  assert.deepEqual(pollingViewers, ["Bearer A"]);
  assert.equal((await service.jobs.wait("new")).state, "succeeded");
  assert.deepEqual(pollingViewers, ["Bearer A", "Bearer B"]);
  const fresh = service.events.subscribe([], () => {});
  fresh.close();
});

test("closing a subscription from its callback discards the rest of a buffered frame batch", async () => {
  const service = await restorableService({
    origin: "https://service.test",
    appId: "a",
    attribution: {},
    fetch: async (url) =>
      String(url).endsWith("/restore")
        ? sessionResponse({ bearer: "b", session: {} })
        : new Response(
            'event: event\ndata: {"id":"first"}\n\nevent: event\ndata: {"id":"second"}\n\n',
          ),
  });
  await service.restore();
  const delivered: string[] = [];
  const subscription = service.events.subscribe([], (event) => {
    delivered.push(event.id);
    subscription.close();
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(delivered, ["first"]);
});
