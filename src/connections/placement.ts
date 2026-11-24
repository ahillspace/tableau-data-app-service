import { invalid } from "../platform/errors.ts";
import type { OutgoingRequest, Placement, StoredCredential } from "./types.ts";

function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

/** A secret endpoint is confined to the configured origin and literal path prefix. */
export function webhookPath(base: string | undefined, value: string): string {
  if (base) {
    const allowed = new URL(base);
    const prefix = allowed.pathname.replace(/\/$/, "") + "/";
    const start = allowed.origin + prefix;
    if (value.startsWith(start)) {
      const suffix = value.slice(start.length);
      const segments = suffix.split("/");
      if (
        suffix.length <= 2048 &&
        segments.every(
          (segment) => segment !== "." && segment !== ".." && /^[A-Za-z0-9._~-]+$/.test(segment),
        )
      )
        return prefix + suffix;
    }
  }
  throw invalid(
    [{ path: "credential.value", rule: "fixed-webhook-url" }],
    "The webhook URL must use the configured API base and a literal path",
  );
}

/**
 * Places a credential on an outgoing request the way the definition says.
 * Only the headers or query parameter named by the placement are set. Every other header,
 * including `Authorization` when the placement is elsewhere, is left as sent.
 */
export function placeCredential(
  request: OutgoingRequest,
  placement: Placement,
  credential: StoredCredential,
  {
    apiBase,
    clientId,
    appSecretProof,
  }: {
    apiBase?: string | undefined;
    clientId?: string | undefined;
    appSecretProof?: string | undefined;
  } = {},
): void {
  const token =
    credential.accessToken ?? (credential.input?.kind === "token" ? credential.input.value : "");
  switch (placement.kind) {
    case "plaid-item":
      throw invalid([{ path: "credential", rule: "plaid-item-request-required" }]);
    case "aws-bedrock-model":
    case "aws-s3-read":
    case "aws-sigv4":
      throw invalid([{ path: "credential", rule: "aws-request-signing-required" }]);
    case "webhook-url": {
      const basePath = apiBase ? new URL(apiBase).pathname.replace(/\/$/, "") : undefined;
      if (
        request.method !== "POST" ||
        basePath === undefined ||
        (request.target !== basePath && request.target !== basePath + "/")
      )
        throw invalid(
          [{ path: "path", rule: "webhook-root-post" }],
          "A fixed webhook accepts a POST to the definition root",
        );
      request.target = webhookPath(apiBase, token);
      return;
    }
    case "basic-api-key":
      if (credential.input?.kind !== "token") throw new Error("Basic API key unavailable");
      setHeader(
        request,
        "authorization",
        `Basic ${Buffer.from(credential.input.value + ":", "utf8").toString("base64")}`,
      );
      return;
    case "basic": {
      if (credential.input?.kind !== "basic") throw new Error("Basic credential unavailable");
      setHeader(
        request,
        "authorization",
        `Basic ${Buffer.from(`${credential.input.username}:${credential.input.password}`, "utf8").toString("base64")}`,
      );
      return;
    }
    case "header-pair":
      if (credential.input?.kind !== "basic") throw new Error("Credential pair unavailable");
      setHeader(request, placement.usernameHeader, credential.input.username);
      setHeader(request, placement.passwordHeader, credential.input.password);
      return;
    case "bearer-client-id":
      if (!clientId || !credential.accessToken)
        throw invalid([{ path: "credential", rule: "oauth-client-and-access-token-required" }]);
      setHeader(request, "authorization", `Bearer ${credential.accessToken}`);
      setHeader(request, placement.name, clientId);
      return;
    case "bearer":
      setHeader(request, "authorization", `Bearer ${token}`);
      return;
    case "header":
      setHeader(request, placement.name, `${placement.prefix ?? ""}${token}`);
      return;
    case "meta-app-secret-proof":
      if (!appSecretProof || credential.input?.kind !== "token")
        throw invalid([{ path: "credential", rule: "meta-proof-required" }]);
      setHeader(request, "authorization", `Bearer ${token}`);
      placeQuery(request, "appsecret_proof", appSecretProof, ["access_token", "appsecret_time"]);
      return;
    case "query":
      placeQuery(request, placement.name, token);
      return;
  }
}

function placeQuery(request: OutgoingRequest, name: string, value: string, remove: string[] = []) {
  const at = request.target.indexOf("?");
  const path = at === -1 ? request.target : request.target.slice(0, at);
  const query = at === -1 ? "" : request.target.slice(at + 1);
  const names = new Set([name, ...remove]);
  const kept = query
    .split("&")
    .filter((pair) => pair !== "" && !names.has(decodeName(pair.split("=")[0] ?? "")));
  kept.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  request.target = `${path}?${kept.join("&")}`;
}

function setHeader(request: OutgoingRequest, name: string, value: string): void {
  const lower = name.toLowerCase();
  request.headers = request.headers.filter(([n]) => n.toLowerCase() !== lower);
  request.headers.push([name, value]);
}

/** Whether a value can be carried by the placement. Header values cannot hold line breaks or NUL. */
export function placeable(placement: Placement, value: string): boolean {
  return placement.kind === "query" || !/[\r\n\0]/.test(value);
}
