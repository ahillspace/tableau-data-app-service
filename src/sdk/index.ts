import {
  decodeNativeMetadata,
  NATIVE_CARRIER,
  NATIVE_METADATA,
  NATIVE_METHOD,
  NATIVE_ORIGIN,
} from "../contracts/native-carrier.ts";
import type { ConfirmedResource, CredentialInput } from "../contracts/operator.js";
import { ReloadProof } from "./reload.ts";

export type { ConfirmedResource, CredentialInput };

/**
 * The browser SDK for Data Apps. It holds the service bearer in memory only, signs in through a
 * service popup, and preserves native provider statuses, headers and streamed bodies. It validates only what it needs
 * to talk to the service and has no runtime dependencies. A browser key protects optional encrypted reload proofs.
 */

const segment = encodeURIComponent;
const definitionPath = (id: string) => `/v1/definitions/${segment(id)}`;
const jobPath = (id: string) => `/v1/jobs/${segment(id)}`;
const BEARER_HEADER = "Tableau-Service-Authorization";
const ERROR_MARKER = "tableau-service-error";
const POPUP_FEATURES = "popup,width=520,height=720";
const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

export type Upstream = "not-sent" | "may-have-been-sent";
export type FieldError = { path: string; rule: string };

/** A failure reported by the service, or by the SDK before it reached the service. */
export class ServiceError extends Error {
  readonly code: string;
  readonly status: number;
  readonly fields: FieldError[] | undefined;
  readonly upstream: Upstream | undefined;
  readonly upstreamStatus: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly confirmedResource: ConfirmedResource | undefined;

  constructor(
    code: string,
    message: string,
    status = 0,
    extra: {
      fields?: FieldError[];
      upstream?: Upstream;
      upstreamStatus?: number;
      retryAfterSeconds?: number;
      confirmedResource?: ConfirmedResource;
    } = {},
  ) {
    super(message);
    this.name = "ServiceError";
    this.code = code;
    this.status = status;
    this.fields = extra.fields;
    this.upstream = extra.upstream;
    this.upstreamStatus = extra.upstreamStatus;
    this.retryAfterSeconds = extra.retryAfterSeconds;
    this.confirmedResource = extra.confirmedResource;
  }
}

export type Attribution = { siteContentUrl?: string; workbook?: string; view?: string };
export type Identity = { deploymentId: string; siteId: string; userId: string };

export type Session = {
  kind: "app" | "operator";
  identity: Identity;
  siteContentUrl: string;
  userName: string;
  appId: string | null;
  attribution: Attribution;
  location: { verified: boolean };
  expiresAt: string;
};

export type ConnectionStatus = "connected" | "not-connected" | "needs-authorization";

export type Definition = {
  id: string;
  displayName: string;
  method: string;
  ownership: "shared" | "personal";
  setup: { oauth: boolean; credential: boolean };
  status: ConnectionStatus;
  account: { id: string; name: string | null } | null;
  authorizedAt: string | null;
  scopes: string[];
};

export type JobState =
  | "queued"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

export type Job = {
  id: string;
  handler: string;
  definitionId: string;
  owner: Identity;
  appId: string;
  submissionKey: string;
  state: JobState;
  attempt: number;
  progress?: unknown;
  externalTaskId?: string;
  cancelRequested: boolean;
  remoteEffectsUnknown: boolean;
  result?: { available: boolean; expiresAt: string };
  error?: { code: string; message: string; fields?: FieldError[]; upstream?: Upstream };
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
};

export type ServiceEvent = {
  id: string;
  definitionId: string;
  type: string;
  account: string;
  payload: unknown;
  receivedAt: string;
};

export type LossReason =
  | "stream-start"
  | "slow-client"
  | "fan-out-overflow"
  | "fan-out-reconnected"
  | "fan-out-unavailable"
  | (string & {});

export type SubscribeOptions = {
  /**
   * Called when events may have been missed. Nothing before it is replayed.
   * Returned promises settle before later frames.
   */
  onLoss?(reason: LossReason): unknown;
  /** Called when the stream stops for good: closed by the service, or refused. */
  onEnd?(reason: string, error?: ServiceError): void;
};

export type Subscription = { close(): void };

export type ServiceOptions = {
  /** The service's origin, such as https://service.example. */
  origin: string;
  /** The Data App's own ID, recorded with each session. */
  appId: string;
  /** Overrides the attribution read from the page URL and referrer. */
  attribution?: Attribution;
  /** Replaces the global `fetch` and `window`, for tests and unusual hosts. */
  fetch?: typeof fetch;
  window?: Window;
};

const FINISHED: readonly JobState[] = ["succeeded", "failed", "cancelled", "interrupted"];

/** Reads site, workbook and view from a Tableau URL, such as `/#/site/sales/views/Book/Sheet`. */
export function readAttribution(...urls: string[]): Attribution {
  for (const value of urls) {
    if (!value) continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    const route = `${url.pathname}${url.hash.replace(/^#/, "")}`;
    const views = /\/views\/([^/?#]+)(?:\/([^/?#]+))?/.exec(route);
    const site = /\/(?:site|t)\/([^/?#]+)/.exec(route);
    if (!views && !site) continue;
    const decode = (part: string | undefined) => {
      try {
        return part ? decodeURIComponent(part) : undefined;
      } catch {
        return undefined;
      }
    };
    const attribution: Attribution = {};
    const siteContentUrl = decode(site?.[1]);
    const workbook = decode(views?.[1]);
    const view = decode(views?.[2]);
    if (siteContentUrl) attribution.siteContentUrl = siteContentUrl;
    if (workbook) attribution.workbook = workbook;
    if (view) attribution.view = view;
    return attribution;
  }
  return {};
}

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function jsonBody(body: unknown): RequestInit {
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function errorFrom(response: Response): Promise<ServiceError> {
  let body:
    | {
        error?: {
          code?: string;
          message?: string;
          fields?: FieldError[];
          upstream?: Upstream;
          upstreamStatus?: number;
          retryAfterSeconds?: number;
          confirmedResource?: ConfirmedResource;
        };
      }
    | undefined;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const error = body?.error;
  return new ServiceError(
    error?.code ?? "service-error",
    error?.message ?? `The service answered ${response.status}`,
    response.status,
    {
      ...(typeof error?.confirmedResource?.kind === "string" &&
      typeof error.confirmedResource.id === "string"
        ? {
            confirmedResource: {
              kind: error.confirmedResource.kind,
              id: error.confirmedResource.id,
            },
          }
        : {}),
      ...(error?.fields ? { fields: error.fields } : {}),
      ...(error?.upstream ? { upstream: error.upstream } : {}),
      ...(error?.upstreamStatus &&
      Number.isInteger(error.upstreamStatus) &&
      error.upstreamStatus >= 100 &&
      error.upstreamStatus <= 599
        ? { upstreamStatus: error.upstreamStatus }
        : {}),
      ...(error?.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    },
  );
}

/** Capture mutable bodies before authentication waits; streams remain single-send. */
function snapshotBody(body: BodyInit): BodyInit {
  if (body instanceof URLSearchParams) return new URLSearchParams(body);
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const copy = new FormData();
    body.forEach((value, name) => copy.append(name, value));
    return copy;
  }
  if (body instanceof ArrayBuffer) return body.slice(0);
  if (ArrayBuffer.isView(body))
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice();
  return body;
}

/** True when a request body can be sent a second time after a refreshed session. */
function replayable(body: BodyInit | null | undefined): boolean {
  return (
    body === undefined ||
    body === null ||
    !(typeof ReadableStream !== "undefined" && body instanceof ReadableStream)
  );
}

/** Waits for a retry or poll, releasing the timer immediately when its owner stops. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

/** Stops a caller's wait when its signal is aborted. */
function abortable<T>(pending: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const done = () => signal.removeEventListener("abort", aborted);
    const aborted = () => {
      done();
      reject(signal.reason);
    };
    signal.addEventListener("abort", aborted);
    pending.finally(done).then(resolve, reject);
    if (signal.aborted) aborted();
  });
}

export class Service {
  readonly origin: string;
  readonly appId: string;
  readonly jobs: Jobs;
  readonly events: Events;
  readonly #fetch: typeof fetch;
  readonly #window: Window | undefined;
  readonly #attribution: Attribution | undefined;
  #background = new AbortController();
  #bearer: string | undefined;
  // Undefined has not selected a viewer; null is a selected viewer whose proof expired.
  #restoreToken: string | null | undefined;
  readonly #reload: ReloadProof;
  #session: Session | undefined;
  #restoring: Promise<boolean> | undefined;
  #signOutRevision = 0;
  #signIn = new AbortController();

  constructor(options: ServiceOptions) {
    const configured = new URL(options.origin);
    if (configured.protocol !== "https:" && configured.protocol !== "http:")
      throw new ServiceError("invalid-options", "The service origin must use HTTP or HTTPS");
    const origin = configured.origin;
    if (!options.appId) throw new ServiceError("invalid-options", "appId is required");
    this.origin = origin;
    this.appId = options.appId;
    this.#attribution = options.attribution;
    this.#window = options.window ?? (typeof window === "undefined" ? undefined : window);
    this.#fetch = options.fetch ?? fetch.bind(globalThis);
    this.#reload = new ReloadProof(this.#window, origin, this.appId);
    this.jobs = new Jobs(this);
    this.events = new Events(this);
  }

  /** The current session, once signed in or restored. */
  get session(): Session | undefined {
    return this.#session;
  }

  get signedIn(): boolean {
    return this.#bearer !== undefined;
  }

  attribution(): Attribution {
    if (this.#attribution) return this.#attribution;
    const w = this.#window;
    return w ? readAttribution(w.location.href, w.document.referrer) : {};
  }

  #declaration(): { appId: string; attribution: Attribution } {
    return { appId: this.appId, attribution: this.attribution() };
  }

  #accept(value: unknown, redeemed = false): Session {
    const body = value as { bearer?: unknown; restoreToken?: unknown; session?: Session } | null;
    const session = body?.session;
    if (
      typeof body?.bearer !== "string" ||
      !body.bearer ||
      !session ||
      session.kind !== "app" ||
      typeof session.identity?.deploymentId !== "string" ||
      !session.identity.deploymentId ||
      typeof session.identity.siteId !== "string" ||
      !session.identity.siteId ||
      typeof session.identity.userId !== "string" ||
      !session.identity.userId ||
      session.appId !== this.appId ||
      (redeemed && (typeof body.restoreToken !== "string" || !body.restoreToken))
    )
      throw new ServiceError("session-response-invalid", "The service returned an invalid session");
    this.#bearer = body.bearer;
    this.#session = session;
    if (redeemed) this.#restoreToken = body.restoreToken as string;
    return session;
  }

  /** @internal Captures the lifetime of background work for the current explicit sign-in. */
  backgroundSignal(): AbortSignal {
    return this.#background.signal;
  }

  #replaceAuthentication(): void {
    this.#restoring = undefined;
    const previous = this.#background;
    this.#background = new AbortController();
    previous.abort(this.#signInRequired());
  }

  #clearBearer(): void {
    this.#bearer = undefined;
    this.#session = undefined;
  }

  /** Forgets the page bearer. The private restore token remains for a later explicit restore. */
  signOut(): void {
    this.#resetSignIn();
    this.#signOutRevision++;
    this.#clearBearer();
    this.#replaceAuthentication();
  }

  /**
   * Restores with this instance's private token or an encrypted browser reload proof. Returns false when the
   * user needs to sign in. Concurrent callers share one attempt.
   */
  restore(): Promise<boolean> {
    const signal = this.#background.signal;
    return (this.#restoring ??= abortable(
      Promise.resolve().then(async () => {
        try {
          if (this.#restoreToken === undefined) {
            const saved = await this.#reload.exchange(() => !signal.aborted);
            if (!signal.aborted) this.#restoreToken = saved;
          }
          if (signal.aborted || !this.#restoreToken) return false;
          const response = await this.#anonymous("/v1/session/restore", {
            ...this.#declaration(),
            restoreToken: this.#restoreToken,
          });
          if (signal.aborted) return false;
          if (response.status === 401 || response.status === 403) {
            this.#clearBearer();
            if (response.status === 401) {
              this.#restoreToken = null;
              this.#reload.remove();
            }
            return false;
          }
          if (!response.ok) throw await errorFrom(response);
          const body: unknown = await response.json().catch(() => undefined);
          if (signal.aborted) return false;
          this.#accept(body);
          return true;
        } finally {
          if (!signal.aborted) this.#restoring = undefined;
        }
      }),
      signal,
    ).catch((error: unknown) => {
      if (signal.aborted) return false;
      throw error;
    }));
  }

  /** Stops only this request's wait; shared authentication state is owned by restore/signOut. */
  #restoreForRequest(signal: AbortSignal | null | undefined): Promise<boolean> {
    signal?.throwIfAborted();
    return abortable(this.restore(), signal);
  }

  /**
   * First sign-in through a service popup. Call it from a user gesture: the popup opens
   * synchronously, before any network call, so the browser allows it.
   */
  signIn(): Promise<Session> {
    const popup = this.#openPopup();
    const signal = this.#resetSignIn();
    this.#replaceAuthentication();
    const pending = (async () => {
      let proof!: string;
      const message = await this.#awaitPopup(
        popup,
        "sign-in",
        async (startup) => {
          proof = base64url(crypto.getRandomValues(new Uint8Array(32)));
          const proofHash = base64url(
            new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(proof))),
          );
          startup.throwIfAborted();
          const start = await this.#anonymous("/v1/app-sign-ins", {
            proofHash,
            ...this.#declaration(),
          });
          if (!start.ok) throw await errorFrom(start);
          return start.json();
        },
        signal,
      );
      signal.throwIfAborted();
      const response = await this.#anonymous(
        `/v1/app-sign-ins/${segment(message.transactionId)}/redeem`,
        { code: message.code, proof },
      );
      if (!response.ok) throw await errorFrom(response);
      return response.json().catch(() => undefined);
    })();
    // Cancel network waits promptly, then let the bounded reload save finish its cleanup.
    return abortable(pending, signal).then(async (body: unknown) => {
      signal.throwIfAborted();
      const session = this.#accept(body, true);
      // Successful interactive consent supersedes restores that started while the popup was open.
      this.#replaceAuthentication();
      await this.#reload.exchange(
        () => !signal.aborted && !!this.#restoreToken,
        this.#restoreToken as string,
      );
      if (!signal.aborted && !this.#bearer) this.#resetSignIn();
      signal.throwIfAborted();
      return session;
    });
  }

  #resetSignIn(): AbortSignal {
    this.#signIn.abort(
      new ServiceError("sign-in-cancelled", "This sign-in was superseded or signed out"),
    );
    this.#signIn = new AbortController();
    return this.#signIn.signal;
  }

  #openPopup(): Window {
    const popup = this.#window?.open("about:blank", "_blank", POPUP_FEATURES);
    if (!popup)
      throw new ServiceError(
        "popup-blocked",
        "The browser blocked the sign-in window; call this from a click",
      );
    return popup;
  }

  /** Watches from popup startup until the service page posts its completion. */
  #awaitPopup(
    popup: Window,
    type: string,
    start: (
      signal: AbortSignal,
      check: () => unknown,
    ) => Promise<{ transactionId: string; url: string }>,
    signal?: AbortSignal,
  ): Promise<{ transactionId: string; code?: unknown }> {
    const w = this.#window as Window;
    return new Promise((resolve, reject) => {
      const startup = new AbortController();
      let active = true;
      let transactionId = "";
      const done = () => {
        active = false;
        startup.abort();
        if (!popup.closed) popup.close();
        w.removeEventListener("message", onMessage);
        signal?.removeEventListener("abort", aborted);
        clearInterval(watch);
      };
      const aborted = () => {
        done();
        reject(signal?.reason);
      };
      const onMessage = (event: MessageEvent) => {
        if (event.origin !== this.origin || event.source !== popup) return;
        const data = event.data as Record<string, unknown> | null;
        // A service page that failed before it knew the transaction reports a generic error.
        const failed = data?.type === "tableau-service:error";
        if (!data || (data.type !== `tableau-service:${type}` && !failed)) return;
        if (
          !failed &&
          (!transactionId || (data.transactionId !== transactionId && data.transactionId !== ""))
        )
          return;
        done();
        if (failed || data.status === "failed")
          reject(
            new ServiceError(
              String(data.code ?? "failed"),
              "The service window reported a failure",
              data.httpStatus as number | undefined,
            ),
          );
        else resolve({ ...data, transactionId });
      };
      const closed = () => {
        if (!popup.closed) return;
        done();
        reject(new ServiceError("popup-closed", "The window was closed before it finished"));
        return true;
      };
      const watch = setInterval(closed, 500);
      w.addEventListener("message", onMessage);
      signal?.addEventListener("abort", aborted);
      if (signal?.aborted) aborted();
      void (async () => {
        const started = await start(startup.signal, closed);
        if (!active || closed()) return;
        transactionId = started.transactionId;
        popup.location.href = started.url;
      })().catch((error: unknown) => {
        if (!active || closed()) return;
        done();
        reject(error);
      });
    });
  }

  /**
   * A service call with the bearer.
   * A marked `401 sign-in-required` means no provider request was sent.
   * With a replayable body, the SDK attempts one restore and resends once only if the identity is unchanged.
   * If restore resolves false, the request throws `sign-in-required`.
   * Restore rejections propagate without replay, including outages and invalid session responses.
   * Any other 401, including a provider's, is never resent.
   */
  request(
    path: string,
    init: RequestInit = {},
    options: { native?: boolean } = {},
  ): Promise<Response> {
    return this.#request(path, init, options);
  }

  async #request(
    path: string,
    init: RequestInit,
    options: { native?: boolean },
    check?: () => unknown,
  ): Promise<Response> {
    const url = new URL(path, this.origin);
    if (!path.startsWith("/") || path.startsWith("//") || url.origin !== this.origin)
      throw new ServiceError(
        "invalid-path",
        "Service requests must use a rooted path on the configured origin",
      );
    // One caller action owns one request, even if its inputs are reused during restoration.
    init = {
      ...init,
      headers: new Headers(init.headers),
      ...(init.body == null ? {} : { body: snapshotBody(init.body) }),
    };
    const signOutRevision = this.#signOutRevision;
    const requireCurrentRequest = () => {
      check?.();
      init.signal?.throwIfAborted();
      if (signOutRevision !== this.#signOutRevision) throw this.#signInRequired();
    };
    if (!this.#bearer) {
      requireCurrentRequest();
      const restored = await this.#restoreForRequest(init.signal);
      requireCurrentRequest();
      if (!restored) throw this.#signInRequired();
    }
    const identity = this.#session?.identity;
    const send = () => {
      requireCurrentRequest();
      const headers = new Headers(init.headers);
      headers.set(BEARER_HEADER, `Bearer ${this.#bearer}`);
      // A front-door redirect must fail without forwarding the bearer; native redirects use a carrier.
      return this.#fetch(url, {
        ...init,
        headers,
        credentials: "omit",
        redirect: "error",
      });
    };
    let response = await send();
    const isServiceError = (r: Response) => !options.native || r.headers.get(ERROR_MARKER) === "1";
    if (
      response.status === 401 &&
      response.headers.get(ERROR_MARKER) === "1" &&
      replayable(init.body) &&
      (await errorFrom(response.clone())).code === "sign-in-required"
    ) {
      requireCurrentRequest();
      const recovered = await this.#restoreForRequest(init.signal);
      requireCurrentRequest();
      if (!recovered) throw this.#signInRequired();
      const restored = this.#session?.identity;
      if (
        !identity ||
        !restored ||
        identity.deploymentId !== restored.deploymentId ||
        identity.siteId !== restored.siteId ||
        identity.userId !== restored.userId
      )
        throw new ServiceError(
          "viewer-changed",
          "The signed-in viewer changed; review the account and start the action again",
          409,
          { upstream: "not-sent" },
        );
      response = await send();
    }
    if (isServiceError(response) && !response.ok) throw await errorFrom(response);
    return response;
  }

  #signInRequired(): ServiceError {
    return new ServiceError("sign-in-required", "Sign in with Tableau to continue", 401);
  }

  #anonymous(path: string, body: unknown): Promise<Response> {
    return this.#fetch(`${this.origin}${path}`, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      ...jsonBody(body),
    });
  }

  /** @internal Used by Jobs and Events. */
  async call<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    const init: RequestInit = {
      method,
      signal: options.signal ?? null,
      ...(body === undefined ? {} : jsonBody(body)),
    };
    return (await (await this.request(path, init)).json()) as T;
  }

  /**
   * A native request behind a definition, including GET/HEAD bodies and inspectable redirects.
   * Versioned browser carriers preserve native status, headers and streamed body without following
   * redirects. Provider errors are returned; service and carrier protocol errors are thrown.
   */
  async fetch(definitionId: string, path: string, init: RequestInit = {}): Promise<Response> {
    if (!path.startsWith("/"))
      throw new ServiceError("invalid-path", "The native path starts with /");
    const method = (init.method ?? "GET").toUpperCase();
    const tunneled =
      method === "HEAD" || (method === "GET" && init.body !== undefined && init.body !== null);
    const headers = new Headers(init.headers);
    headers.set(NATIVE_CARRIER, "1");
    headers.delete(NATIVE_METHOD);
    if (tunneled) headers.set(NATIVE_METHOD, method);
    if (
      typeof FormData !== "undefined" &&
      init.body instanceof FormData &&
      headers.has("content-type")
    )
      throw new ServiceError("invalid-request", "Let the browser set Content-Type for FormData");
    const response = await this.request(
      `/v1/native/${segment(definitionId)}${path}`,
      {
        ...init,
        headers,
        ...(tunneled ? { method: "POST" } : {}),
      },
      { native: true },
    );
    const metadata = response.headers.get(NATIVE_METADATA);
    if (
      metadata === null &&
      !(tunneled && method === "HEAD") &&
      !response.headers.has(NATIVE_ORIGIN)
    )
      return response;
    try {
      if (
        metadata === null ||
        response.status !== 200 ||
        response.headers.get(NATIVE_ORIGIN) !== "provider"
      )
        throw new Error();
      const native = decodeNativeMetadata(metadata, tunneled && method === "HEAD");
      const bodyless = method === "HEAD" || [204, 205, 304].includes(native.status);
      if (bodyless) await response.body?.cancel();
      return new Response(bodyless ? null : response.body, {
        status: native.status,
        headers: native.headers,
      });
    } catch {
      await response.body?.cancel().catch(() => {});
      throw new ServiceError(
        "native-protocol-error",
        "The service returned invalid native response metadata",
      );
    }
  }

  /** Calls a named code capability. */
  async capability<T = unknown>(definitionId: string, name: string, input?: unknown): Promise<T> {
    const body = await this.call<{ result: T }>(
      "POST",
      `/v1/capabilities/${segment(definitionId)}/${segment(name)}`,
      { input },
    );
    return body.result;
  }

  /** Definitions this user's site may use, with ownership and this user's connection status. */
  definitions(): Promise<Definition[]> {
    return this.#definitions();
  }

  async #definitions(signal?: AbortSignal): Promise<Definition[]> {
    return (
      await this.call<{ definitions: Definition[] }>("GET", "/v1/definitions", undefined, {
        ...(signal ? { signal } : {}),
      })
    ).definitions;
  }

  async definition(id: string): Promise<Definition | undefined> {
    return (await this.definitions()).find((d) => d.id === id);
  }

  /**
   * Connects a personal OAuth definition in a service popup. Call it from a user gesture.
   * Resolves with the definition once connected.
   */
  connect(definitionId: string): Promise<Definition> {
    const popup = this.#openPopup();
    const background = this.#background.signal;
    const pending = (async () => {
      await this.#awaitPopup(
        popup,
        "connect",
        async (signal, check) =>
          (
            await this.#request(
              `${definitionPath(definitionId)}/connect`,
              { method: "POST", signal },
              {},
              check,
            )
          ).json(),
        background,
      );
      background.throwIfAborted();
      const definition = (await this.#definitions(background)).find((d) => d.id === definitionId);
      background.throwIfAborted();
      if (definition?.status !== "connected")
        throw new ServiceError("connect-incomplete", "The connection was not completed");
      return definition;
    })();
    return abortable(pending, background);
  }

  /** Stores the signed-in user's write-only credential for a personal definition. */
  async setCredential(definitionId: string, credential: CredentialInput): Promise<Definition> {
    return (
      await this.call<{ definition: Definition }>(
        "PUT",
        `${definitionPath(definitionId)}/credential`,
        {
          credential,
        },
      )
    ).definition;
  }

  /** Ends this user's personal connection. */
  async disconnect(definitionId: string): Promise<boolean> {
    return (
      await this.call<{ disconnected: boolean }>(
        "DELETE",
        `${definitionPath(definitionId)}/connection`,
      )
    ).disconnected;
  }
}

export type SubmitOptions = {
  /** The definition whose credential the handler uses. */
  definition: string;
  /** The submission key: the same key and input return the same Job. A random key is used when omitted. */
  key?: string;
};

export class Jobs {
  readonly #service: Service;
  constructor(service: Service) {
    this.#service = service;
  }

  async submit(handler: string, input: unknown, options: SubmitOptions): Promise<Job> {
    const body = await this.#service.call<{ job: Job }>("POST", "/v1/jobs", {
      handler,
      definitionId: options.definition,
      input,
      submissionKey: options.key ?? crypto.randomUUID(),
    });
    return body.job;
  }

  async get(id: string, options: { signal?: AbortSignal } = {}): Promise<Job> {
    return (await this.#service.call<{ job: Job }>("GET", jobPath(id), undefined, options)).job;
  }

  async list(filter: { state?: JobState; limit?: number; before?: string } = {}): Promise<Job[]> {
    const query = new URLSearchParams();
    if (filter.state) query.set("state", filter.state);
    if (filter.before) query.set("before", filter.before);
    if (filter.limit) query.set("limit", String(filter.limit));
    const suffix = query.size ? `?${query}` : "";
    return (await this.#service.call<{ jobs: Job[] }>("GET", `/v1/jobs${suffix}`)).jobs;
  }

  async result<T = unknown>(id: string): Promise<T> {
    return (await this.#service.call<{ result: T }>("GET", `${jobPath(id)}/result`)).result;
  }

  async cancel(id: string): Promise<Job> {
    return (await this.#service.call<{ job: Job }>("POST", `${jobPath(id)}/cancel`)).job;
  }

  /** Polls until the Job finishes and returns it. */
  async wait(
    id: string,
    options: { intervalMs?: number; signal?: AbortSignal } = {},
  ): Promise<Job> {
    const interval = options.intervalMs ?? 2_000;
    const background = this.#service.backgroundSignal();
    const signal = options.signal ? AbortSignal.any([options.signal, background]) : background;
    for (;;) {
      signal.throwIfAborted();
      const job = await this.get(id, { signal });
      signal.throwIfAborted();
      if (FINISHED.includes(job.state)) return job;
      await pause(interval, signal);
    }
  }
}

export class Events {
  readonly #service: Service;
  constructor(service: Service) {
    this.#service = service;
  }

  /**
   * Opens a live event stream for definitions. The stream reconnects after a dropped connection
   * and reports `possible-loss`; it stops for good when closed, when the service ends it, or when
   * the service refuses it. Returned callback promises settle before later frames are delivered.
   */
  subscribe(
    definitionIds: string[],
    onEvent: (event: ServiceEvent) => unknown,
    options: SubscribeOptions = {},
  ): Subscription {
    const controller = new AbortController();
    const { signal } = controller;
    const background = this.#service.backgroundSignal();
    let attempt = 0;
    const path = `/v1/events/stream?definitions=${segment(definitionIds.join(","))}`;
    const end = (reason: string, error?: ServiceError) => {
      if (signal.aborted) return;
      close();
      options.onEnd?.(reason, error);
    };
    const close = () => {
      background.removeEventListener("abort", signedOut);
      controller.abort();
    };
    const signedOut = () => end("sign-in-required", background.reason as ServiceError);
    background.addEventListener("abort", signedOut, { once: true });
    const run = async () => {
      while (!signal.aborted) {
        try {
          const response = await this.#service.request(path, { signal });
          const finished = await this.#read(response, onEvent, options, signal, () => {
            attempt = 0;
          });
          if (finished !== undefined) return end(finished);
        } catch (error) {
          if (signal.aborted) return;
          if (
            error instanceof ServiceError &&
            (error.code === "event-callback-failed" || (error.status >= 400 && error.status < 500))
          )
            return end(error.code, error);
        }
        const delay = RECONNECT_MS[Math.min(attempt++, RECONNECT_MS.length - 1)] as number;
        await pause(delay, signal);
      }
    };
    void run();
    return { close };
  }

  /** Reads frames until the stream ends; returns the service's end reason, or undefined when it dropped. */
  async #read(
    response: Response,
    onEvent: (event: ServiceEvent) => unknown,
    options: SubscribeOptions,
    signal: AbortSignal,
    onHealthy: () => void,
  ): Promise<string | undefined> {
    let elapsed = 0;
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const cancelled = () => reader.cancel().catch(() => {});
    signal.addEventListener("abort", cancelled, { once: true });
    try {
      signal.throwIfAborted();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const startedAt = Date.now();
        const { value, done } = await reader.read();
        elapsed += Date.now() - startedAt;
        signal.throwIfAborted();
        if (done) return undefined;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          signal.throwIfAborted();
          const block = buffer.slice(0, boundary);
          // Waiting for traffic over one heartbeat interval confirms a sustained connection.
          if (elapsed >= 25_000) onHealthy();
          buffer = buffer.slice(boundary + 2);
          let name = "message";
          const data: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue;
            const colon = line.indexOf(":");
            const field = colon < 0 ? line : line.slice(0, colon);
            const text = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
            if (field === "event") name = text;
            else if (field === "data") data.push(text);
          }
          if (!data.length) continue;
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(data.join("\n"));
          } catch {
            continue;
          }
          if (name === "end") return String(parsed.reason);
          try {
            const pending =
              name === "event"
                ? onEvent(parsed as ServiceEvent)
                : name === "possible-loss"
                  ? options.onLoss?.(String(parsed.reason))
                  : undefined;
            await abortable(Promise.resolve(pending), signal);
          } catch {
            throw new ServiceError(
              "event-callback-failed",
              "An event callback failed and stopped the stream",
            );
          }
        }
      }
    } finally {
      signal.removeEventListener("abort", cancelled);
      await cancelled();
      reader.releaseLock();
    }
  }
}

/** Creates the SDK for one Data App and one service. */
export function createService(options: ServiceOptions): Service {
  return new Service(options);
}
