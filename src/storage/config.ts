import { readFileSync } from "node:fs";
import pg from "pg";
import type { DatabaseTls } from "../persistence/database.ts";
import { isTlsServerName } from "../platform/settings.ts";

/**
 * Who creates each workspace's database logins: TDAS itself, as a provisioner with CREATEROLE, or
 * the database host (such as a managed service's credential API), with TDAS verifying them.
 */
export type RoleProvisioning = "create" | "supplied";

export type HerokuAutomation = { appId: string; addonId: string; token: string };

export type StorageConfiguration =
  | {
      url: URL;
      tls: DatabaseTls;
      connections: number;
      provisioning: RoleProvisioning;
      automation?: HerokuAutomation;
    }
  | { reason: string };

const AUTOMATION_SETTINGS = [
  "STORAGE_HOST_AUTOMATION",
  "STORAGE_HEROKU_APP_ID",
  "STORAGE_HEROKU_ADDON_ID",
  "STORAGE_HEROKU_TOKEN",
] as const;

const SETTINGS = [
  "STORAGE_DATABASE_URL",
  "STORAGE_DATABASE_CA_CERT",
  "STORAGE_DATABASE_TLS_SERVER_NAME",
  "STORAGE_WORKSPACE_CONNECTIONS",
  "STORAGE_ROLE_PROVISIONING",
  ...AUTOMATION_SETTINGS,
] as const;

/** Credentials do not identify a database; the driver's effective host, port and name do. */
export function databaseIdentity(connectionString: string): string {
  const client = new pg.Client({ connectionString });
  const host = (client.host ?? "").toLowerCase().replace(/\.+$/, "");
  const port = client.port ?? 5432;
  const name = client.database ?? "";
  if (!host || !name || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid connection options");
  return `${host}:${port}/${name}`;
}

/** A misconfigured optional component must not stop native routing. */
export function storageConfiguration(
  env: Record<string, string | undefined>,
  coreUrl: string,
): StorageConfiguration | undefined {
  const raw = env.STORAGE_DATABASE_URL;
  if (!SETTINGS.some((name) => env[name])) return undefined;
  let url: URL;
  try {
    url = new URL(raw ?? "");
    if (
      !/^postgres(ql)?:$/.test(url.protocol) ||
      !url.hostname ||
      !url.username ||
      !url.password ||
      !/^\/[^/]+$/.test(url.pathname) ||
      url.search ||
      url.hash
    )
      throw new Error("Invalid URL");
    if (databaseIdentity(raw ?? "") === databaseIdentity(coreUrl))
      return {
        reason:
          "STORAGE_DATABASE_URL must name a dedicated Storage database distinct from DATABASE_URL",
      };
  } catch {
    return {
      reason: "STORAGE_DATABASE_URL must name the dedicated PostgreSQL database and provisioner",
    };
  }
  const budget = env.STORAGE_WORKSPACE_CONNECTIONS || "8";
  const connections = Number(budget);
  if (!/^\d+$/.test(budget) || connections < 1 || !Number.isSafeInteger(connections))
    return { reason: "STORAGE_WORKSPACE_CONNECTIONS must be a positive connection count" };
  let ca: string | undefined;
  const cert = env.STORAGE_DATABASE_CA_CERT;
  if (cert) {
    try {
      ca = cert.includes("-----BEGIN CERTIFICATE-----") ? cert : readFileSync(cert, "utf8");
      if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("No certificate");
    } catch {
      return { reason: "STORAGE_DATABASE_CA_CERT must provide a readable PEM certificate" };
    }
  }
  const serverName = env.STORAGE_DATABASE_TLS_SERVER_NAME || undefined;
  if (serverName !== undefined && !isTlsServerName(serverName))
    return {
      reason: "STORAGE_DATABASE_TLS_SERVER_NAME must be the host name the certificate names",
    };
  const provisioning = env.STORAGE_ROLE_PROVISIONING || "create";
  if (provisioning !== "create" && provisioning !== "supplied")
    return { reason: "STORAGE_ROLE_PROVISIONING must be create or supplied" };
  const config = { url, tls: { ca, serverName }, connections, provisioning } as const;
  if (!AUTOMATION_SETTINGS.some((name) => env[name] !== undefined)) return config;
  if (env.STORAGE_HOST_AUTOMATION !== "heroku" || provisioning !== "supplied")
    return {
      reason:
        "Heroku automation requires STORAGE_HOST_AUTOMATION=heroku and STORAGE_ROLE_PROVISIONING=supplied",
    };
  const appId = env.STORAGE_HEROKU_APP_ID;
  const addonId = env.STORAGE_HEROKU_ADDON_ID;
  const token = env.STORAGE_HEROKU_TOKEN;
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
  if (!appId || !uuid.test(appId) || !addonId || !uuid.test(addonId))
    return { reason: "STORAGE_HEROKU_APP_ID and STORAGE_HEROKU_ADDON_ID must be UUIDs" };
  if (!token || !/^[!-~]+$/.test(token))
    return { reason: "STORAGE_HEROKU_TOKEN must be a nonempty Heroku API token" };
  return {
    ...config,
    automation: { appId: appId.toLowerCase(), addonId: addonId.toLowerCase(), token },
  };
}
