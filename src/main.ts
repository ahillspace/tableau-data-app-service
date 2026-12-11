/**
 * Process entry points for API, worker and host administration. Serving roles require the
 * current database schema and activated admission policy.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DefinitionStore } from "./connections/definitions.ts";
import { ConnectionService } from "./connections/service.ts";
import { createEvents } from "./events/index.ts";
import { installedExtensions } from "./extensions/index.ts";
import { type FilesConfiguration, filesConfiguration } from "./files/index.ts";
import { createApi } from "./http/app.ts";
import { caller, operator } from "./http/auth.ts";
import type { ServiceContribution, ServiceDeployment, ServiceGuards } from "./http/services.ts";
import {
  type Admission,
  type AdmissionPolicy,
  activateAdmission,
  admissionDenied,
  InstallationAdmission,
  loadAdmissionPolicy,
} from "./identity/admission.ts";
import { applyBootstrap } from "./identity/directory.ts";
import { IdentityService } from "./identity/sessions.ts";
import {
  type DeploymentAdapter,
  TableauCloudAdapter,
  tableauClientMetadata,
} from "./identity/tableau-cloud.ts";
import { tableauMembership, verifyMembership } from "./identity/tableau-membership.ts";
import { JobService } from "./jobs/service.ts";
import type { JobLimits } from "./jobs/types.ts";
import { JobWorker } from "./jobs/worker.ts";
import { Metrics } from "./operations/metrics.ts";
import { Operations } from "./operations/status.ts";
import {
  assertSchemaCurrent,
  type Db,
  migrate,
  openDatabase,
  transaction,
} from "./persistence/database.ts";
import { type Bootstrap, loadBootstrap } from "./platform/bootstrap.ts";
import { systemClock } from "./platform/clock.ts";
import { ServiceError } from "./platform/errors.ts";
import { Log } from "./platform/log.ts";
import { Outbound } from "./platform/outbound.ts";
import {
  type Installation,
  loadSettings,
  resolveInstallation,
  type Settings,
} from "./platform/settings.ts";
import { NativeRouter } from "./router/router.ts";
import { Sealer } from "./sealing/sealer.ts";
import {
  type RoleProvisioning,
  type StorageConfiguration,
  storageConfiguration,
} from "./storage/config.ts";
import type { StorageAuthorization } from "./storage/registry.ts";
import { Maintenance } from "./worker/maintenance.ts";
import { WorkerRole } from "./worker/role.ts";

type Role = "migrate" | "api" | "worker" | "admission-activate";
type Command = Role | "storage-init";

/** What a role has opened, closed in reverse order on shutdown or when startup fails part-way. */
class Resources {
  readonly #closers: (() => Promise<void>)[] = [];
  add<T>(value: T, close: (value: T) => Promise<void>): T {
    this.#closers.push(() => close(value));
    return value;
  }
  async close(): Promise<void> {
    const errors: unknown[] = [];
    for (const close of this.#closers.splice(0).reverse()) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Failed to close API or worker resources");
  }
  /** Runs startup; when it fails, whatever it opened is closed before the error propagates. */
  async starting<T>(start: () => Promise<T>): Promise<T> {
    try {
      return await start();
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
  }
}
const COMMANDS: readonly Command[] = [
  "migrate",
  "api",
  "worker",
  "storage-init",
  "admission-activate",
];

export type Loaded = {
  settings: Settings;
  bootstrap: Bootstrap;
  policy: AdmissionPolicy;
  installation: Installation;
  log: Log;
  storage?: StorageConfiguration | undefined;
  files?: FilesConfiguration | undefined;
};

/** Settings, bootstrap and the values they share, with every secret registered with the log. */
export function load(
  env: Record<string, string | undefined> = process.env,
  log = new Log(),
): Loaded {
  const settings = loadSettings(env);
  for (const key of settings.sealingKeys.keys.values()) log.protect(key.toString("base64"));
  log.protect(new URL(settings.databaseUrl).password || undefined);
  if (settings.redisUrl) log.protect(new URL(settings.redisUrl).password || undefined);
  const bootstrap = loadBootstrap(settings.bootstrap);
  log.protect(env.STORAGE_HEROKU_TOKEN);
  const storage = storageConfiguration(env, settings.databaseUrl);
  if (storage && "url" in storage) log.protect(storage.url.password);
  const files = filesConfiguration(env);
  if (files && "accessKeyId" in files) {
    log.protect(files.secretAccessKey);
    log.protect(files.sessionToken);
  }
  return {
    settings,
    bootstrap,
    policy: loadAdmissionPolicy(env, bootstrap, log),
    installation: resolveInstallation(settings, bootstrap),
    log,
    storage,
    files,
  };
}

export function jobLimits(settings: Settings): JobLimits {
  return {
    inputBytes: settings.jobInputCap,
    resultBytes: settings.jobResultCap,
    runtimeSeconds: settings.jobRuntimeCapSeconds,
    resultRetentionSeconds: settings.jobResultRetentionSeconds,
    recordRetentionSeconds: settings.jobRecordRetentionSeconds,
  };
}

function database(settings: Settings, role: Role, resources: Resources): Db {
  const { db } = openDatabase({
    url: settings.databaseUrl,
    tls: settings.databaseTls,
    schema: settings.databaseSchema,
    applicationName: `tdas-${role}`,
  });
  return resources.add(db, (d) => d.destroy());
}

function outbound(settings: Settings, resources: Resources): Outbound {
  const out = new Outbound({
    connectTimeoutMs: settings.upstreamConnectTimeoutMs,
    headersTimeoutMs: settings.upstreamHeadersTimeoutMs,
    idleTimeoutMs: settings.upstreamIdleTimeoutMs,
  });
  return resources.add(out, (o) => o.close());
}

/** The connections component both serving roles share. */
function connectionsFor(
  db: Db,
  loaded: Loaded,
  admission: Admission,
  out: Outbound,
  metrics: Metrics,
): ConnectionService {
  const { settings, installation, log } = loaded;
  const sealer = new Sealer(settings.sealingKeys);
  const definitions = new DefinitionStore({
    db,
    extensions: installedExtensions(),
    sealer,
    clock: systemClock,
  });
  return new ConnectionService({
    db,
    admission,
    definitions,
    sealer,
    outbound: out,
    publicOrigin: installation.publicOrigin,
    clock: systemClock,
    log: log.child({ component: "connections" }),
    metrics,
  });
}

function adapters(
  bootstrap: Bootstrap,
  publicOrigin: string,
  out: Outbound,
): Map<string, DeploymentAdapter> {
  // Tableau's sign-in and REST hosts are public, so private addresses are refused.
  const fetch = out.fetcher(false);
  return new Map(
    bootstrap.deployments.map((d) => [
      d.id,
      new TableauCloudAdapter({
        deploymentId: d.id,
        podOrigin: d.podOrigin,
        clientId: tableauClientMetadata(publicOrigin).client_id,
        fetch,
      }) as DeploymentAdapter,
    ]),
  );
}

/** Runs until SIGTERM or SIGINT, then stops in order. A second signal exits at once. */
function onShutdown(log: Log, stop: () => Promise<void>): void {
  let stopping = false;
  const handle = (signal: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    log.info("stopping", { signal });
    stop().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error("stop failed", { error });
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", () => handle("SIGTERM"));
  process.on("SIGINT", () => handle("SIGINT"));
}

export async function runMigrate(loaded: Loaded): Promise<void> {
  const { settings, log } = loaded;
  const resources = new Resources();
  try {
    const applied = await migrate(database(settings, "migrate", resources), {
      schema: settings.databaseSchema,
    });
    log.info("migrations complete", { applied });
  } finally {
    await resources.close();
  }
}

async function activeAdmission(db: Db, { policy, log }: Loaded, out: Outbound) {
  const admission = new InstallationAdmission({
    db,
    policy,
    clock: systemClock,
    log,
    checkGroups: tableauMembership(policy.membership, out.fetcher(false), log),
  });
  await admission.isRestricted();
  return admission;
}

function activationFixtures(policy: AdmissionPolicy, args: string[]): unknown {
  if (!policy.sites.length && args.length === 1 && args[0] === "--default") return;
  if (policy.sites.length && !args.length) return;
  if (policy.membership.length && args.length === 2 && args[0] === "--verify-groups" && args[1]) {
    try {
      return JSON.parse(readFileSync(args[1] === "-" ? 0 : args[1], "utf8"));
    } catch {
      throw new ServiceError(
        500,
        "invalid-admission-fixtures",
        "Supply readable group verification JSON",
      );
    }
  }
  throw new ServiceError(
    500,
    "invalid-admission-activation",
    "Use admission-activate for named users, --verify-groups <file> for groups, or --default with the policy unset",
  );
}

async function runAdmissionActivation(loaded: Loaded, args: string[]): Promise<void> {
  const { settings, policy, log } = loaded;
  const fixtures = activationFixtures(policy, args);
  const resources = new Resources();
  try {
    const db = database(settings, "admission-activate", resources);
    await assertSchemaCurrent(db);
    const out = outbound(settings, resources);
    await verifyMembership(
      policy.sites,
      tableauMembership(policy.membership, out.fetcher(false), log),
      fixtures,
    );
    await activateAdmission(db, policy);
    log.info("Admission policy activated", { restricted: policy.sites.length > 0 });
  } finally {
    await resources.close();
  }
}

/** Serialize publication with changes to site trust and the active admission policy. */
function storageAuthorization(db: Db, admission: InstallationAdmission): StorageAuthorization {
  return async (identityId, trustedSiteId, publish) => {
    const result = await transaction(db, async (tx) => {
      if (!(await admission.allows(tx, { identityId, trustedSiteId }))) return;
      return { value: await publish() };
    });
    // A negative Tableau decision must reach the shared cache even when creation is denied.
    if (!result) throw admissionDenied();
    return result.value;
  };
}

function startTelemetry(metrics: Metrics, operations: Operations, resources: Resources): void {
  const flush = setInterval(() => void metrics.flush(), 10_000);
  const heartbeat = setInterval(() => void operations.heartbeat(), 15_000);
  flush.unref();
  heartbeat.unref();
  void operations.heartbeat();
  resources.add({ flush, heartbeat }, async (timers) => {
    clearInterval(timers.flush);
    clearInterval(timers.heartbeat);
    await metrics.drain();
    await operations.heartbeat();
  });
}

export type Running = { port: number; stop: () => Promise<void> };

export async function runApi(
  loaded: Loaded,
  deployments: readonly ServiceDeployment[] = [],
): Promise<Running> {
  const resources = new Resources();
  return await resources.starting(() => startApi(loaded, resources, deployments));
}

async function startApi(
  loaded: Loaded,
  resources: Resources,
  deployments: readonly ServiceDeployment[],
): Promise<Running> {
  const { settings, bootstrap, installation, log, storage, files } = loaded;
  const sealer = new Sealer(settings.sealingKeys);
  const db = database(settings, "api", resources);
  await assertSchemaCurrent(db);
  const out = outbound(settings, resources);
  const admission = await activeAdmission(db, loaded, out);
  await applyBootstrap(db, bootstrap, log);
  const identity = new IdentityService({
    db,
    admission,
    adapters: adapters(bootstrap, installation.publicOrigin, out),
    publicOrigin: installation.publicOrigin,
    signInLimitSeconds: installation.signInLimitSeconds,
    clock: systemClock,
    log: log.child({ component: "identity" }),
  });
  const filesOptions = { sealer, publicOrigin: installation.publicOrigin, identity };
  const configured: ServiceDeployment[] = [...deployments];
  if (storage) {
    if ("reason" in storage) {
      const { storageDeployment } = await import("./storage/service.ts");
      configured.push(storageDeployment(storage, db, sealer));
      if (files) {
        const { filesDeployment } = await import("./files/index.ts");
        configured.push(
          filesDeployment(
            files,
            { unavailable: "Files requires Storage to be available" },
            filesOptions,
          ),
        );
      }
    } else {
      const { createStorageRuntime, storageDeploymentFromRuntime } = await import(
        "./storage/service.ts"
      );
      const runtime = createStorageRuntime(storage, sealer, storageAuthorization(db, admission));
      configured.push(storageDeploymentFromRuntime(storage, db, runtime));
      if (files) {
        const { filesDeployment } = await import("./files/index.ts");
        configured.push(filesDeployment(files, runtime.registry, filesOptions));
      }
    }
  } else if (files) {
    const { filesDeployment } = await import("./files/index.ts");
    configured.push(
      filesDeployment(
        files,
        { unavailable: "Files requires Storage to be configured" },
        filesOptions,
      ),
    );
  }
  if (new Set(configured.map(({ id }) => id)).size !== configured.length)
    throw new Error("Duplicate service deployment ID");
  const instanceId = randomUUID(),
    startedAt = new Date();
  const metrics = new Metrics({ db, instanceId, log });
  const connections = connectionsFor(db, loaded, admission, out, metrics);
  const jobs = new JobService({
    db,
    connections,
    limits: jobLimits(settings),
    publicOrigin: installation.publicOrigin,
    clock: systemClock,
    log: log.child({ component: "jobs" }),
  });
  const events = await createEvents({
    publicOrigin: installation.publicOrigin,
    redisUrl: settings.redisUrl,
    connections,
    clock: systemClock,
    log,
    sessionUntil: (principal) => identity.sessionUntil(principal.sessionId),
  });
  if (events) {
    resources.add(events, (e) => e.close());
    await events.start();
  }
  const operations = new Operations({
    db,
    instanceId,
    role: "api",
    startedAt,
    log,
    metrics,
    eventsEnabled: !!events,
    eventsReady: () => events?.ready ?? false,
    version: "0.1.0",
  });
  startTelemetry(metrics, operations, resources);
  const services: ServiceContribution[] = [];
  const guards: ServiceGuards = {
    requireCaller: (request) => caller(identity, request),
    requireOperator: (request) =>
      operator(identity, request, {
        publicOrigin: installation.publicOrigin,
        consoleEnabled: settings.consoleEnabled,
      }),
  };
  for (const { id, contractHref, publicHref, open } of configured) {
    const mounted = await open?.(guards);
    if (mounted?.close) resources.add(mounted, async (service) => service.close?.());
    services.push({
      id,
      contractHref,
      ...(publicHref ? { publicHref } : {}),
      ...(mounted ? { mounted } : {}),
    });
  }
  const app = await createApi({
    db,
    publicOrigin: installation.publicOrigin,
    consoleEnabled: settings.consoleEnabled,
    toolsHtmlEnabled: settings.toolsHtmlEnabled,
    metrics,
    operations,
    services,
    identity,
    connections,
    router: new NativeRouter({
      connections,
      outbound: out,
      log: log.child({ component: "router" }),
      metrics,
    }),
    jobs,
    events,
    log: log.child({ component: "http" }),
  });
  resources.add(app, (a) => a.close());
  await app.listen({ port: settings.port, host: "0.0.0.0" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : settings.port;
  log.info("api listening", { port, events: events !== undefined });
  return { port, stop: () => resources.close() };
}

export async function runWorker(loaded: Loaded): Promise<Running> {
  const resources = new Resources();
  return await resources.starting(() => startWorker(loaded, resources));
}

async function startWorker(loaded: Loaded, resources: Resources): Promise<Running> {
  const { settings, installation, log } = loaded;
  const db = database(settings, "worker", resources);
  await assertSchemaCurrent(db);
  const out = outbound(settings, resources);
  const admission = await activeAdmission(db, loaded, out);
  const instanceId = randomUUID(),
    startedAt = new Date();
  const metrics = new Metrics({ db, instanceId, log });
  const connections = connectionsFor(db, loaded, admission, out, metrics);
  const jobs = new JobService({
    db,
    connections,
    limits: jobLimits(settings),
    publicOrigin: installation.publicOrigin,
    clock: systemClock,
    log: log.child({ component: "jobs" }),
  });
  const worker = new JobWorker({
    db,
    connections,
    jobs,
    clock: systemClock,
    log: log.child({ component: "worker" }),
    concurrency: settings.workerConcurrency,
  });
  const operations = new Operations({
    db,
    instanceId,
    role: "worker",
    startedAt,
    log,
    metrics,
    eventsEnabled: false,
    eventsReady: () => false,
    version: "0.1.0",
  });
  startTelemetry(metrics, operations, resources);
  const role = new WorkerRole({
    db,
    worker,
    maintenance: new Maintenance({
      db,
      jobs: worker,
      clock: systemClock,
      log: log.child({ component: "maintenance" }),
      cleanup: () => operations.cleanup(),
    }),
    log,
  });
  resources.add(role, (r) => r.stop());
  const port = await role.start(settings.workerHealthPort);
  const { storage } = loaded;
  if (storage && "url" in storage && storage.automation) {
    const [{ openStorageRegistry }, { HerokuStorageHost }, { StorageProvisioner }] =
      await Promise.all([
        import("./storage/registry.ts"),
        import("./storage/heroku.ts"),
        import("./storage/provisioner.ts"),
      ]);
    const authorization = storageAuthorization(db, admission);
    const { pool, registry } = openStorageRegistry(
      storage,
      new Sealer(settings.sealingKeys),
      authorization,
    );
    resources.add(pool, (p) => p.end());
    const provisioner = new StorageProvisioner({
      appId: storage.automation.appId,
      addonId: storage.automation.addonId,
      pool,
      registry,
      authorization,
      host: new HerokuStorageHost(storage.automation, storage.url, pool, out.fetcher(false)),
      log: log.child({ component: "storage" }),
    });
    resources.add(provisioner, (p) => p.stop());
    provisioner.start();
  }
  log.info("worker running", { healthPort: port, concurrency: settings.workerConcurrency });
  return { port, stop: () => resources.close() };
}

async function runStorageInit(loaded: Loaded, args: string[]): Promise<void> {
  let confirmed: RoleProvisioning | undefined;
  if (args.length) {
    const [flag, mode] = args;
    if (
      args.length !== 2 ||
      flag !== "--confirm-existing-role-provisioning" ||
      (mode !== "create" && mode !== "supplied")
    )
      throw new ServiceError(
        500,
        "storage-init-failed",
        "Usage: storage-init [--confirm-existing-role-provisioning create|supplied]",
      );
    confirmed = mode;
  }
  const { storage } = loaded;
  if (!storage || "reason" in storage)
    throw new ServiceError(
      500,
      "storage-settings-invalid",
      storage?.reason ?? "Set STORAGE_DATABASE_URL before storage-init",
    );
  const [{ installStorage }, { storagePool }] = await Promise.all([
    import("./storage/install.ts"),
    import("./storage/postgres.ts"),
  ]);
  const pool = storagePool(storage.url.href, storage.tls, 1);
  try {
    await installStorage(pool, storage.provisioning, confirmed, storage.automation);
    loaded.log.info("Storage initialized");
  } catch (error) {
    throw new ServiceError(
      500,
      "storage-init-failed",
      error instanceof ServiceError
        ? error.message
        : "Check the dedicated Storage database, TLS, PostgreSQL version and provisioner privileges",
      { cause: error },
    );
  } finally {
    await pool.end();
  }
}

async function main(argv: string[]): Promise<void> {
  const role = argv[0] as Command;
  const log = new Log();
  if (!COMMANDS.includes(role)) {
    log.error("unknown role", { role: argv[0] ?? null, roles: COMMANDS });
    process.exitCode = 2;
    return;
  }
  try {
    const loaded = load(process.env, log.child({ role }));
    if (role === "admission-activate") return await runAdmissionActivation(loaded, argv.slice(1));
    if (role === "storage-init") return await runStorageInit(loaded, argv.slice(1));
    if (role === "migrate") return await runMigrate(loaded);
    const running = role === "api" ? await runApi(loaded) : await runWorker(loaded);
    onShutdown(loaded.log, running.stop);
  } catch (error) {
    // The log treats a bare `code` as secret, so the stable error code goes under its own name.
    if (error instanceof ServiceError)
      log.error(error.message, {
        role,
        errorCode: error.code,
        ...(error.fields ? { fields: error.fields } : {}),
      });
    else log.error("startup failed", { role, error });
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
