import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { KyselyPlugin } from "kysely";
import type { ProviderPackage } from "../../src/extensions/provider.ts";
import { createApi } from "../../src/http/app.ts";
import { JobService } from "../../src/jobs/service.ts";
import { Metrics } from "../../src/operations/metrics.ts";
import { Operations } from "../../src/operations/status.ts";
import { openDatabase } from "../../src/persistence/database.ts";
import { Log } from "../../src/platform/log.ts";
import type { Outbound } from "../../src/platform/outbound.ts";
import { NativeRouter } from "../../src/router/router.ts";
import { connectionsHarness } from "./connections.ts";
import { caCert, freshDatabase, testKeys } from "./db.ts";
import { appSignIn, identityHarness, operatorSignIn, tableauSignIn } from "./identity.ts";
import { fixtureSetup } from "./resources.ts";
import { TableauStandIn } from "./tableau.ts";

/** Actual listening API replicas, independent pools, shared schema and synthetic signed identity. */
export async function intakeFixture(
  consoleEnabled = false,
  providerPackages?: ProviderPackage[],
  connectionDbPlugin?: KyselyPlugin,
) {
  return fixtureSetup(async (resources) => {
    const database = await freshDatabase();
    resources.defer(() => database.close());
    const tableau = await new TableauStandIn().start();
    resources.defer(() => tableau.close());
    const keys = testKeys(),
      lines: string[] = [],
      log = new Log((line) => lines.push(line));
    const replica = async (nativeOutbound?: Outbound) =>
      fixtureSetup(async (replicaResources) => {
        const { db } = openDatabase({
          url: database.url,
          tls: { ca: caCert() },
          applicationName: "tdas-intake-replica",
        });
        replicaResources.defer(() => db.destroy());
        const h = await identityHarness(db, tableau);
        replicaResources.defer(() => h.close());
        const c = connectionsHarness(connectionDbPlugin ? db.withPlugin(connectionDbPlugin) : db, {
          keys,
          outbound: h.outbound,
          clock: h.clock,
          ...(providerPackages ? { providerPackages } : {}),
        });
        const instanceId = randomUUID(),
          metrics = new Metrics({ db, instanceId, clock: h.clock, log });
        const operations = new Operations({
          signInLimitSeconds: 7 * 86400,
          db,
          instanceId,
          role: "api",
          startedAt: h.clock.now(),
          clock: h.clock,
          log,
          metrics,
          eventsEnabled: false,
          eventsReady: () => false,
          version: "synthetic",
        });
        const jobs = new JobService({
          db,
          connections: c.connections,
          publicOrigin: "https://service.test",
          clock: h.clock,
          log,
          limits: {
            inputBytes: 4096,
            resultBytes: 4096,
            runtimeSeconds: 3600,
            resultRetentionSeconds: 86400,
            recordRetentionSeconds: 86400,
          },
        });
        const api = await createApi({
          db,
          publicOrigin: "https://service.test",
          identity: h.identity,
          connections: c.connections,
          router: new NativeRouter({
            connections: c.connections,
            outbound: nativeOutbound ?? h.outbound,
            log,
            metrics,
          }),
          jobs,
          events: undefined,
          log,
          consoleEnabled,
          metrics,
          operations,
        });
        replicaResources.defer(() => api.close());
        await api.listen({ port: 0, host: "127.0.0.1" });
        const origin = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
        resources.defer(() => replicaResources.disposeAsync());
        return { db, h, c, api, origin, metrics, operations, instanceId };
      });
    const first = await replica();
    const operator = await tableauSignIn(first.h, tableau, {
      siteId: "site-a",
      siteContentUrl: "alpha",
      userId: "user-op",
      userName: "op@example.com",
    });
    const grant = await operatorSignIn(first.h, operator.cookie);
    const app = await appSignIn(first.h, operator.cookie);
    const site = await database.db
      .selectFrom("trusted_sites")
      .select("id")
      .executeTakeFirstOrThrow();
    const call = (
      path: string,
      options: {
        method?: string;
        body?: unknown;
        bearer?: string;
        origin?: string;
        headers?: Record<string, string>;
      } = {},
    ) =>
      fetch(`${options.origin ?? first.origin}${path}`, {
        method: options.method ?? (options.body === undefined ? "GET" : "POST"),
        headers: {
          "Tableau-Service-Authorization": `Bearer ${options.bearer ?? grant.bearer}`,
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
          ...options.headers,
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        redirect: "manual",
      });
    return {
      ...first,
      first,
      replica,
      tableau,
      siteId: site.id,
      operator,
      grant,
      app,
      call,
      lines,
      keys,
      close: () => resources.disposeAsync(),
    };
  });
}
