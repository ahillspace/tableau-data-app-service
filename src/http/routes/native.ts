import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  encodeNativeMetadata,
  NATIVE_CARRIER,
  NATIVE_METADATA,
  NATIVE_METHOD,
  NATIVE_ORIGIN,
} from "../../contracts/native-carrier.ts";
import { ServiceError } from "../../platform/errors.ts";
import { caller } from "../auth.ts";
import { corsHeaders, exposeHeader } from "../cors.ts";
import { objectBody, param } from "../request.ts";
import type { Services } from "../services.ts";

const PREFIX = "/v1/native/";

function rawHeaderPairs(request: IncomingMessage): [string, string][] {
  const pairs: [string, string][] = [];
  const raw = request.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) pairs.push([raw[i] as string, raw[i + 1] as string]);
  return pairs;
}

/** The request target after `/v1/native/{definitionId}`, exactly as the app sent it. */
function nativeTarget(url: string): { definitionId: string; target: string } {
  const rest = url.slice(PREFIX.length);
  const end = rest.search(/[/?]/);
  const encoded = end < 0 ? rest : rest.slice(0, end);
  let definitionId: string;
  try {
    definitionId = decodeURIComponent(encoded);
  } catch {
    definitionId = encoded;
  }
  return { definitionId, target: end < 0 ? "" : rest.slice(end) };
}

function hasBody(request: IncomingMessage): boolean {
  const length = request.headers["content-length"];
  return (
    request.headers["transfer-encoding"] !== undefined || (length !== undefined && length !== "0")
  );
}

/**
 * Native routing. Bodies are never parsed: the raw request stream goes upstream and the provider's
 * response stream comes back, both with backpressure. A client abort aborts the upstream request.
 */
export function nativeRoutes(app: FastifyInstance, services: Services): void {
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_request, _payload, done) => done(null, undefined));
    // Native traffic has no content-type rule. Fastify refuses a malformed content type before any
    // parser runs, so the parsed copy is replaced with a neutral one; the router forwards rawHeaders,
    // which keep the app's value as sent.
    scope.addHook("onRequest", async (request) => {
      if (request.raw.headers["content-type"] !== undefined)
        request.raw.headers["content-type"] = "application/octet-stream";
    });

    const forward = async (request: FastifyRequest, reply: FastifyReply) => {
      const raw = request.raw;
      const { definitionId, target } = nativeTarget(raw.url ?? "");
      const controller = new AbortController();
      const abort = () =>
        controller.abort(new ServiceError(499, "client-closed", "The client closed the request"));
      const res = reply.raw;
      res.once("close", () => {
        if (!res.writableFinished) abort();
      });
      const principal = await caller(services.identity, request);
      const controls = rawHeaderPairs(raw);
      const values = (name: string) =>
        controls
          .filter(([key]) => key.toLowerCase() === name.toLowerCase())
          .map(([, value]) => value);
      const carrier = values(NATIVE_CARRIER);
      const original = values(NATIVE_METHOD);
      if (
        carrier.length > 1 ||
        (carrier.length === 1 && carrier[0] !== "1") ||
        original.length > 1 ||
        (original.length &&
          (raw.method !== "POST" || carrier[0] !== "1" || !["GET", "HEAD"].includes(original[0]!)))
      )
        throw new ServiceError(400, "invalid-request", "Invalid native browser carrier controls", {
          upstream: "not-sent",
        });
      const method = original[0] ?? raw.method ?? "GET";
      const upstream = await services.router
        .forward({
          principal,
          definitionId,
          method,
          target,
          headers: rawHeaderPairs(raw),
          body: hasBody(raw) ? raw : null,
          signal: controller.signal,
        })
        .catch((error: unknown) => {
          // The forwarding transport leaves inbound ownership here so the error reaches the client.
          // An incomplete body cannot be reused as another request after that response.
          if (!raw.complete) reply.header("connection", "close");
          throw error;
        });
      const metadataCarrier =
        carrier[0] === "1" &&
        ((upstream.status >= 300 && upstream.status <= 399) || original[0] === "HEAD");
      let responseHeaders = upstream.headers;
      if (metadataCarrier) {
        try {
          const metadata = encodeNativeMetadata({
            version: 1,
            status: upstream.status,
            headers: privateHeaders(upstream.headers),
          });
          const bodyless = method === "HEAD" || [204, 205, 304].includes(upstream.status);
          responseHeaders = [
            [NATIVE_METADATA, metadata],
            [NATIVE_ORIGIN, "provider"],
            ...(!bodyless
              ? upstream.headers.filter(([name]) =>
                  ["content-type", "content-encoding", "content-length"].includes(
                    name.toLowerCase(),
                  ),
                )
              : []),
          ];
        } catch {
          upstream.body.destroy();
          throw new ServiceError(
            502,
            "native-protocol-error",
            "The provider response exceeds the browser metadata limit",
            { upstream: "may-have-been-sent" },
          );
        }
      }
      reply.hijack();
      await sendNative(
        raw,
        res,
        metadataCarrier ? 200 : upstream.status,
        responseHeaders,
        upstream.body,
        abort,
        services,
        upstream.completeWithoutBody,
        method === "HEAD" || [204, 205, 304].includes(upstream.status),
      );
    };

    scope.route({
      method: scope.supportedMethods,
      url: "/v1/native/:definitionId",
      handler: forward,
    });
    scope.route({
      method: scope.supportedMethods,
      url: "/v1/native/:definitionId/*",
      handler: forward,
    });
  });

  app.register(async (scope) => {
    const jsonBodies = new WeakMap<FastifyRequest, string>();
    const parseJson = scope.getDefaultJsonParser("error", "error");
    scope.removeContentTypeParser("application/json");
    // Retain number spellings for operations that require lossless integer inputs.
    // The default parser still owns JSON acceptance and transport errors.
    scope.addContentTypeParser<string>(
      "application/json",
      { parseAs: "string" },
      (request, body, done) => {
        jsonBodies.set(request, body);
        parseJson(request, body, done);
      },
    );
    scope.post("/v1/capabilities/:definitionId/:name", async (request, reply) => {
      const controller = new AbortController();
      reply.raw.once("close", () => {
        if (!reply.raw.writableFinished)
          controller.abort(new ServiceError(499, "client-closed", "The client closed the request"));
      });
      const principal = await caller(services.identity, request);
      const result = await services.router.capability(
        principal,
        param(request, "definitionId"),
        param(request, "name"),
        objectBody(request).input,
        controller.signal,
        jsonBodies.get(request),
      );
      return { result: result ?? null };
    });
  });
}

function privateHeaders(headers: [string, string][]): [string, string][] {
  return [
    ...headers.filter(([name]) => {
      const lower = name.toLowerCase();
      return (
        lower !== "cache-control" &&
        lower !== "surrogate-control" &&
        lower !== "cdn-cache-control" &&
        !lower.endsWith("-cdn-cache-control")
      );
    }),
    ["cache-control", "private, no-store"],
    ["cdn-cache-control", "no-store"],
  ];
}

async function sendNative(
  request: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: [string, string][],
  body: NodeJS.ReadableStream & { destroy(error?: Error): void },
  abort: () => void,
  services: Services,
  completeWithoutBody: () => void,
  bodyless: boolean,
): Promise<void> {
  const cors = corsHeaders(request);
  const outgoing = [...privateHeaders(headers), ...Object.entries(cors)];
  const expose = exposeHeader(outgoing.map(([name]) => name));
  const flat: string[] = [];
  for (const [name, value] of outgoing) flat.push(name, value);
  if (expose) flat.push("access-control-expose-headers", expose);
  const initialHeaders = res.getHeaders();
  try {
    res.writeHead(status, flat);
  } catch (error) {
    body.destroy();
    services.log.warn("native response headers not sendable", { status, error });
    if (!res.headersSent) {
      // Node can stage a prefix of the provider's fields before writeHead throws.
      // Restore the web edge's fields before constructing the service error.
      for (const name of res.getHeaderNames()) res.removeHeader(name);
      for (const [name, value] of Object.entries(initialHeaders))
        if (value !== undefined) res.setHeader(name, value);
      res.writeHead(502, {
        "content-type": "application/json",
        "tableau-service-error": "1",
        "cache-control": "private, no-store",
        ...cors,
        "access-control-expose-headers": exposeHeader([
          "content-type",
          "tableau-service-error",
          "cache-control",
        ]),
      });
      res.end(
        JSON.stringify(
          new ServiceError(
            502,
            "upstream-interrupted",
            "The provider's response could not be relayed",
            { upstream: "may-have-been-sent" },
          ).toBody(),
        ),
      );
    } else res.destroy();
    return;
  }
  if (bodyless) {
    completeWithoutBody();
    body.destroy();
    res.end();
    return;
  }
  try {
    await pipeline(body, res);
  } catch (error) {
    // The upstream ended mid-body or the client left; either way the client response ends with an error.
    abort();
    if (!res.destroyed) res.destroy(error as Error);
  }
}
