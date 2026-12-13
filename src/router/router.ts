import { Readable } from "node:stream";
import { z } from "zod";
import { operationRequiresConnection } from "../connections/extensions.ts";
import { selectApiHost } from "../connections/hosts.ts";
import { type ConnectionService, checkoutError } from "../connections/service.ts";
import type {
  ConnectionDefinition,
  CredentialLease,
  OutgoingRequest,
} from "../connections/types.ts";
import type { ProviderRequest } from "../extensions/provider.ts";
import { SERVICE_COOKIE_PREFIX } from "../http/cookies.ts";
import type { Principal } from "../identity/types.ts";
import type { Metrics } from "../operations/metrics.ts";
import { invalid, notFound, ServiceError } from "../platform/errors.ts";
import { inexactJsonIntegers } from "../platform/json-integers.ts";
import type { Log } from "../platform/log.ts";
import type { Outbound } from "../platform/outbound.ts";
import { fieldErrorOptions, fieldErrors } from "../platform/validation.ts";

/**
 * Headers that describe one connection, not the exchange. Removed in both directions.
 * `Expect` is included because the transport sends bodies without a 100-continue handshake.
 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "expect",
]);

export const HOST_HEADER = "tableau-service-host";

export type NativeRequest = {
  principal: Principal;
  definitionId: string;
  method: string;
  /** Everything after `/v1/native/{definitionId}`, path and query, exactly as the app sent it. */
  target: string;
  /** Raw header pairs as received. */
  headers: [string, string][];
  body: Readable | null;
  signal: AbortSignal;
};

export type NativeResponse = {
  status: number;
  headers: [string, string][];
  body: Readable;
  completeWithoutBody(): void;
};

function hopByHop(headers: [string, string][]): Set<string> {
  const named = new Set(HOP_BY_HOP);
  for (const [name, value] of headers)
    if (name.toLowerCase() === "connection")
      for (const token of value.split(",")) named.add(token.trim().toLowerCase());
  return named;
}

/** A Cookie header without the service's own cookies, or undefined when nothing else is left. */
function withoutServiceCookies(value: string): string | undefined {
  const kept = value
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair && !pair.startsWith(SERVICE_COOKIE_PREFIX));
  return kept.length ? kept.join("; ") : undefined;
}

/**
 * Request headers as the provider receives them: the app's, minus the service's own headers and
 * cookies and hop-by-hop headers. Every other cookie the app sends passes through.
 */
export function forwardableRequestHeaders(headers: [string, string][]): [string, string][] {
  const drop = hopByHop(headers);
  const forwarded: [string, string][] = [];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (drop.has(lower) || lower.startsWith("proxy-") || lower.startsWith("tableau-service-"))
      continue;
    if (lower === "cookie") {
      const kept = withoutServiceCookies(value);
      if (kept !== undefined) forwarded.push([name, kept]);
      continue;
    }
    forwarded.push([name, value]);
  }
  return forwarded;
}

/**
 * Response headers as the app receives them: the provider's, minus hop-by-hop, the provider's CORS
 * answer, transport policy and any header in the service's own `Tableau-Service-` namespace, so only
 * the service can set its transport policy or mark a response as its own.
 */
export function forwardableResponseHeaders(headers: [string, string][]): [string, string][] {
  const drop = hopByHop(headers);
  return headers.filter(([name]) => {
    const lower = name.toLowerCase();
    return (
      !drop.has(lower) &&
      !lower.startsWith("proxy-") &&
      !lower.startsWith("access-control-") &&
      lower !== "strict-transport-security" &&
      !lower.startsWith("tableau-service-")
    );
  });
}

/**
 * Picks the API host and builds the raw request target. The app's path is kept byte for byte;
 * the only rule is that the URL it names stays on the chosen host and under its base path.
 */
export function destination(
  definition: ConnectionDefinition,
  target: string,
  requestedHost: string | undefined,
): { origin: string; authority: string; target: string; url: URL } {
  const host = selectApiHost(definition.apiHosts, requestedHost);
  const base = host.url;
  const basePath = base.pathname.replace(/\/$/, "");
  if (target !== "" && !target.startsWith("/") && !target.startsWith("?"))
    throw invalid(
      [{ path: "path", rule: "under-api-host" }],
      "The path must stay under the API host",
    );
  const raw = `${basePath}${target}` || "/";
  let url: URL;
  try {
    url = new URL(raw.startsWith("/") ? raw : `/${raw}`, base.origin);
  } catch {
    throw invalid(
      [{ path: "path", rule: "under-api-host" }],
      "The path must stay under the API host",
    );
  }
  const under =
    url.pathname === basePath ||
    url.pathname === `${basePath}/` ||
    url.pathname.startsWith(`${basePath}/`) ||
    basePath === "";
  if (url.origin !== base.origin || !under)
    throw invalid(
      [{ path: "path", rule: "under-api-host" }],
      "The path must stay under the API host",
    );
  return {
    origin: base.origin,
    authority: host.authority,
    target: raw.startsWith("/") ? raw : `/${raw}`,
    url,
  };
}

/** Forwards a Data App's native request with the definition's credential and streams the answer back. */
export class NativeRouter {
  readonly #connections: ConnectionService;
  readonly #outbound: Outbound;
  readonly #log: Log;
  readonly #metrics: Metrics | undefined;

  constructor(options: {
    connections: ConnectionService;
    outbound: Outbound;
    log: Log;
    metrics?: Metrics;
  }) {
    this.#connections = options.connections;
    this.#outbound = options.outbound;
    this.#log = options.log;
    this.#metrics = options.metrics;
  }

  /** Sends the request once. Never retries; a transport failure says whether the provider may have received it. */
  async forward(request: NativeRequest): Promise<NativeResponse> {
    let admitted = false;
    let upstreamMs: number | undefined;
    let recorded = false;
    const record = (status: number | "transport-error" | "cancelled" | "service-error") => {
      if (recorded || !admitted) return;
      recorded = true;
      try {
        this.#metrics?.recordNative({
          definitionId: request.definitionId,
          status,
          ...(upstreamMs !== undefined ? { upstreamMs } : {}),
        });
      } catch {}
    };
    try {
      const requested = request.headers.find(([n]) => n.toLowerCase() === HOST_HEADER)?.[1];
      const lease = await this.#connections.checkout(
        request.principal,
        request.definitionId,
        request.signal,
        requested,
      );
      admitted = true;
      const { host, response, elapsed } = await this.#send(
        request.principal,
        lease,
        {
          ...request,
          path: request.target,
          ...(requested !== undefined ? { host: requested } : {}),
        },
        request.signal,
      );
      upstreamMs = elapsed;
      response.body.once("end", () => record(response.status));
      response.body.once("error", () =>
        record(request.signal.aborted ? "cancelled" : "transport-error"),
      );
      response.body.once("close", () =>
        record(
          response.body.readableEnded
            ? response.status
            : request.signal.aborted
              ? "cancelled"
              : "transport-error",
        ),
      );
      this.#log.info("native request", {
        definitionId: request.definitionId,
        method: request.method,
        host,
        status: response.status,
      });
      return { ...response, completeWithoutBody: () => record(response.status) };
    } catch (error) {
      if (
        error instanceof ServiceError &&
        [
          "not-connected",
          "needs-authorization",
          "not-in-audience",
          "definition-disabled",
          "refresh-failed",
          "refresh-uncertain",
          "exchange-failed",
          "exchange-uncertain",
          "credential-incomplete",
          "credential-unavailable",
        ].includes(error.code)
      )
        admitted = true;
      record(
        request.signal.aborted
          ? "cancelled"
          : error instanceof ServiceError && error.code.startsWith("upstream-")
            ? "transport-error"
            : error instanceof ServiceError
              ? error.status
              : "service-error",
      );
      throw error;
    }
  }

  async #send(
    principal: Principal,
    lease: CredentialLease,
    request: ProviderRequest,
    signal: AbortSignal,
    observe?: { start(): void; finish(sent: boolean): void },
  ): Promise<{
    host: string;
    elapsed: number;
    response: Omit<NativeResponse, "completeWithoutBody">;
  }> {
    signal.throwIfAborted();
    const chosen = destination(lease.definition, request.path, request.host);
    const outgoing: OutgoingRequest = {
      method: request.method,
      target: chosen.target,
      headers: forwardableRequestHeaders(request.headers ?? []),
    };
    let body = request.body ?? null;
    if (lease.prepareRequest) {
      if (request.credentials === "omit")
        throw invalid([
          {
            path: "credentials",
            rule:
              lease.definition.credentialPlacement.kind === "plaid-item"
                ? "plaid-item-credential-required"
                : "aws-signature-required",
          },
        ]);
      const upload =
        body instanceof Readable
          ? this.#outbound.watchUpload(
              body,
              new ServiceError(504, "upstream-timeout", "The request upload timed out", {
                upstream: "not-sent",
              }),
            )
          : body;
      try {
        body = await lease.prepareRequest(chosen.url, outgoing, upload, signal);
      } finally {
        if (upload instanceof Readable) upload.destroy();
      }
      // A signed request can spend the entire admission lifetime reading a client upload.
      if (request.body instanceof Readable) await this.#connections.admission.require(principal);
      signal.throwIfAborted();
    } else if (request.credentials === "omit") {
      if (lease.definition.credentialPlacement.kind === "webhook-url")
        throw invalid([{ path: "credentials", rule: "fixed-webhook-credential-required" }]);
    } else lease.apply(outgoing);
    if (!lease.prepareRequest) outgoing.headers.push(["host", chosen.authority]);
    const started = performance.now();
    observe?.start();
    try {
      const response = await this.#outbound.request(chosen.url, {
        method: request.method,
        rawTarget: outgoing.target,
        headers: outgoing.headers,
        body,
        signal,
        privateHosts: lease.definition.privateHosts,
      });
      const elapsed = performance.now() - started;
      observe?.finish(true);
      if (response.status === 401 && request.credentials !== "omit" && lease.rejectSession) {
        try {
          await lease.rejectSession();
        } catch {
          this.#log.warn("Rejected provider session could not be cleared", {
            definitionId: lease.definition.id,
          });
        }
      }
      return {
        host: chosen.url.host,
        elapsed,
        response: { ...response, headers: forwardableResponseHeaders(response.headers) },
      };
    } catch (error) {
      observe?.finish(!(error instanceof ServiceError && error.upstream === "not-sent"));
      throw error;
    }
  }

  /** Admits an attached operation against the live definition and scopes every send to that generation. */
  async capability(
    principal: Principal,
    definitionId: string,
    name: string,
    input: unknown,
    signal: AbortSignal,
    jsonBody?: string,
  ): Promise<unknown> {
    const [admission] = await this.#connections.appDefinitions(principal, definitionId);
    const definition = admission?.definition;
    const binding = definition?.operations?.[name];
    if (!admission || !definition || !binding?.enabled)
      throw notFound("capability-not-found", "No such capability");
    const resolved = this.#connections.definitions.extensions.resolve(name, binding, definition);
    if (!resolved.ready)
      throw new ServiceError(503, "capability-unavailable", "This operation is unavailable", {
        upstream: "not-sent",
      });
    const { operation } = resolved.installed;
    const args = operation.input.safeParse(input, fieldErrorOptions);
    if (!args.success) throw invalid(fieldErrors(args.error, "input"));
    if (operation.exactInputIntegers && jsonBody !== undefined) {
      const errors = inexactJsonIntegers(jsonBody, "input");
      if (errors.length) throw invalid(errors);
    }
    if (operationRequiresConnection(operation, definition) && admission.view.status !== "connected")
      throw checkoutError(admission.view.status);

    const controller = new AbortController();
    const scopedSignal = AbortSignal.any([signal, controller.signal]);
    const responses = new Set<Readable>();
    let mayHaveSent = false;
    let sendsInProgress = 0;
    const observe = {
      start: () => {
        sendsInProgress++;
      },
      finish: (sent: boolean) => {
        sendsInProgress--;
        mayHaveSent ||= sent;
      },
    };
    const classifyFailure = (error: unknown) => {
      const upstream = mayHaveSent || sendsInProgress > 0 ? "may-have-been-sent" : "not-sent";
      if (error instanceof ServiceError && error.code !== "sign-in-required")
        return new ServiceError(error.status, error.code, error.message, {
          ...(error.fields ? { fields: error.fields } : {}),
          ...(error.confirmedResource ? { confirmedResource: error.confirmedResource } : {}),
          ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
          ...(error.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: error.retryAfterSeconds }
            : {}),
          upstream,
        });
      return new ServiceError(502, "capability-failed", "The operation failed", { upstream });
    };
    try {
      scopedSignal.throwIfAborted();
      const result = await operation.run({
        input: args.data,
        options: resolved.options,
        signal: scopedSignal,
        upstream: {
          request: async (request) => {
            try {
              scopedSignal.throwIfAborted();
              const lease = await this.#connections.checkout(
                principal,
                definitionId,
                scopedSignal,
                request.host,
                definition.generation,
              );
              const { response } = await this.#send(
                principal,
                lease,
                request,
                scopedSignal,
                observe,
              );
              responses.add(response.body);
              response.body.on("error", () => {});
              response.body.once("close", () => responses.delete(response.body));
              return response;
            } catch (error) {
              throw classifyFailure(error);
            }
          },
        },
      });
      const output = operation.output.safeParse(result);
      if (!output.success || !z.json().safeParse(output.data).success)
        throw new ServiceError(
          502,
          "capability-result-invalid",
          "The operation returned an invalid result",
        );
      return output.data;
    } catch (error) {
      throw classifyFailure(error);
    } finally {
      for (const body of responses) body.destroy();
      controller.abort();
    }
  }
}
