import { isUtf8 } from "node:buffer";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { invalid } from "../platform/errors.ts";

/** Validate UTF-8 before the default JSON parser decodes application input. */
export function parseJsonBodies(
  scope: FastifyInstance,
  capture?: (request: FastifyRequest, text: string) => void,
): void {
  const parseJson = scope.getDefaultJsonParser("error", "error");
  scope.removeContentTypeParser("application/json");
  scope.addContentTypeParser<Buffer>(
    "application/json",
    { parseAs: "buffer" },
    (request, body, done) => {
      if (!isUtf8(body)) {
        done(invalid([{ path: "", rule: "utf8" }], "The JSON body must be valid UTF-8"));
        return;
      }
      const text = body.toString("utf8");
      capture?.(request, text);
      parseJson(request, text, done);
    },
  );
}

/** Retain validated JSON text only in route scopes that need its exact representation. */
export function captureJsonBodies(
  scope: FastifyInstance,
): (request: FastifyRequest) => string | undefined {
  const bodies = new WeakMap<FastifyRequest, string>();
  parseJsonBodies(scope, (request, text) => bodies.set(request, text));
  return (request) => bodies.get(request);
}

/** The JSON object body of a request. A missing body is an empty object. */
export function objectBody(request: FastifyRequest): Record<string, unknown> {
  const body = request.body;
  if (body === undefined || body === null) return {};
  if (typeof body !== "object" || Array.isArray(body) || Buffer.isBuffer(body))
    throw invalid([{ path: "", rule: "type:object" }]);
  return body as Record<string, unknown>;
}

export function param(request: FastifyRequest, name: string): string {
  return String((request.params as Record<string, string>)[name] ?? "");
}

export function query(request: FastifyRequest, name: string): string | undefined {
  const value = (request.query as Record<string, unknown> | undefined)?.[name];
  if (Array.isArray(value)) return value.length ? String(value[value.length - 1]) : undefined;
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function queryList(request: FastifyRequest, name: string): string[] {
  const value = (request.query as Record<string, unknown> | undefined)?.[name];
  const values = Array.isArray(value)
    ? value.map(String)
    : typeof value === "string"
      ? [value]
      : [];
  return values
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter(Boolean);
}

export function limitQuery(request: FastifyRequest): number | undefined {
  const raw = query(request, "limit");
  if (raw === undefined) return undefined;
  if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1)
    throw invalid([{ path: "limit", rule: "integer:1-" }]);
  return Number(raw);
}
