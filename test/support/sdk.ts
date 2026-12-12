import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { SIGN_IN_COOKIE } from "../../src/http/cookies.ts";
import {
  createService,
  type Identity,
  type ServiceOptions,
  type Session,
} from "../../src/sdk/index.ts";

type SessionReply = {
  bearer?: string;
  restoreToken?: string;
  session?: Partial<Omit<Session, "identity">> & { identity?: Partial<Identity> };
};

/** Complete synthetic session envelopes, with only the fields relevant to each test overridden. */
export function sessionResponse(body: SessionReply = {}): Response {
  return Response.json({
    bearer: "fixture-bearer",
    ...body,
    session: {
      kind: "app",
      siteContentUrl: "alpha",
      userName: "viewer@example.com",
      appId: "a",
      attribution: {},
      location: { verified: false },
      expiresAt: "2999-01-01T00:00:00Z",
      ...body.session,
      identity: {
        deploymentId: "cloud",
        siteId: "site-a",
        userId: "user-a",
        ...body.session?.identity,
      },
    },
  });
}

/** Establishes a private restore token through the SDK's popup/proof flow, then discards its bearer.
 * With a cookie this uses the actual API and first-party sign-in page; otherwise only bootstrap
 * is synthetic. Subsequent calls use the caller's fetch and window without interception.
 */
export async function restorableService(
  options: ServiceOptions,
  signInCookie?: string,
  factory: typeof createService = createService,
) {
  let bootstrapping = true;
  let proofHash: string | undefined;
  const listeners = new Set<(event: MessageEvent) => void>();
  const origin = new URL(options.origin).origin;
  const popupFailed = Promise.withResolvers<never>();
  const popup = {
    closed: false,
    close() {
      this.closed = true;
    },
    location: {
      set href(url: string) {
        queueMicrotask(() => {
          void (async () => {
            let code = "fixture-completion";
            if (signInCookie !== undefined) {
              const page = await fetch(`${origin}${new URL(url).pathname}`, {
                method: "POST",
                headers: { cookie: `${SIGN_IN_COOKIE}=${signInCookie}` },
                redirect: "error",
              });
              assert.equal(page.status, 200);
              const posted = /postMessage\((\{.*?\}), "\*"\)/.exec(await page.text())?.[1];
              assert.ok(posted, "the first-party page posts a completion code");
              code = JSON.parse(posted).code;
            }
            for (const listener of [...listeners])
              listener({
                origin,
                source: popup,
                data: {
                  type: "tableau-service:sign-in",
                  transactionId: new URL(url).pathname.split("/").at(-1),
                  code,
                },
              } as unknown as MessageEvent);
          })().catch(popupFailed.reject);
        });
      },
    },
  };
  const window = {
    get location() {
      return bootstrapping ? { href: `${origin}/app` } : (options.window?.location ?? { href: "" });
    },
    get document() {
      return bootstrapping ? { referrer: "" } : (options.window?.document ?? { referrer: "" });
    },
    open(...args: Parameters<Window["open"]>) {
      return bootstrapping ? popup : options.window?.open(...args);
    },
    addEventListener(name: string, listener: (event: MessageEvent) => void) {
      if (bootstrapping) listeners.add(listener);
      else options.window?.addEventListener(name, listener as EventListener);
    },
    removeEventListener(name: string, listener: (event: MessageEvent) => void) {
      if (bootstrapping) listeners.delete(listener);
      else options.window?.removeEventListener(name, listener as EventListener);
    },
  } as unknown as Window;
  const service = factory({
    ...options,
    window,
    fetch: async (input, init) => {
      if (bootstrapping && signInCookie === undefined) {
        assert.equal(init?.credentials, "omit");
        assert.equal(init?.redirect, "error");
        if (String(input).endsWith("/v1/app-sign-ins")) {
          proofHash = JSON.parse(String(init?.body)).proofHash;
          return Response.json({ transactionId: "fixture", url: `${origin}/sign-in/fixture` });
        }
        assert.ok(String(input).endsWith("/v1/app-sign-ins/fixture/redeem"));
        const body = JSON.parse(String(init?.body));
        assert.equal(body.code, "fixture-completion");
        assert.equal(createHash("sha256").update(body.proof).digest("base64url"), proofHash);
        return sessionResponse({
          restoreToken: "fixture-restore-token",
          session: { appId: options.appId },
        });
      }
      return (options.fetch ?? fetch)(input, init);
    },
  });
  const signingIn = service.signIn();
  try {
    await Promise.race([signingIn, popupFailed.promise]);
  } catch (error) {
    service.signOut();
    await signingIn.catch(() => {});
    throw error;
  }
  service.signOut();
  bootstrapping = false;
  return service;
}
