import { DefinitionStore } from "../../src/connections/definitions.ts";
import { Extensions, type JobHandlerDefinition } from "../../src/connections/extensions.ts";
import { ConnectionService } from "../../src/connections/service.ts";
import type { ProviderPackage } from "../../src/extensions/provider.ts";
import {
  type Admission,
  activateAdmission,
  InstallationAdmission,
} from "../../src/identity/admission.ts";
import type { Principal } from "../../src/identity/types.ts";
import type { Db } from "../../src/persistence/database.ts";
import { Log } from "../../src/platform/log.ts";
import type { Outbound } from "../../src/platform/outbound.ts";
import type { SealingKeys } from "../../src/platform/settings.ts";
import { Sealer } from "../../src/sealing/sealer.ts";
import type { MovableClock } from "./identity.ts";

/** Exercise persisted decisions across owner checkout and worker replicas without live Tableau. */
export async function groupAdmission(db: Db, clock: MovableClock, owner: Principal) {
  const { deploymentId, siteId } = owner.identity;
  const policy = {
    revision: "test-groups",
    sites: [{ deploymentId, siteId, usernames: [], groups: ["TDAS"] }],
    membership: [],
  };
  await activateAdmission(db, policy);
  type Decision = "allow" | "deny" | "offline";
  let result: Decision = "allow";
  const admission = new InstallationAdmission({
    db,
    clock,
    log: new Log(() => {}),
    policy,
    checkGroups: async (subject) => {
      if (result === "offline") throw new Error("Tableau unavailable");
      return subject.identity.userId === owner.identity.userId && result === "allow";
    },
  });
  return {
    policy,
    admission,
    async expire(next: Decision) {
      result = next;
      clock.offsetMs += 5 * 60_000;
      await db
        .updateTable("admission_decisions")
        .set({ expires_at: new Date(0) })
        .where("identity_id", "=", owner.identityId)
        .execute();
    },
  };
}

export type ConnectionsHarness = {
  connections: ConnectionService;
  definitions: DefinitionStore;
  sealer: Sealer;
  lines: string[];
};

/** One replica's connections component over a shared database. */
export function connectionsHarness(
  db: Db,
  options: {
    keys: SealingKeys;
    admission?: Admission;
    metrics?: { recordCredentialFailure(id: string, operation: "refresh" | "exchange"): void };
    outbound: Outbound;
    clock: MovableClock;
    jobHandlers?: JobHandlerDefinition[];
    providerPackages?: ProviderPackage[];
    publicOrigin?: string;
  },
): ConnectionsHarness {
  const lines: string[] = [];
  const log = new Log((line) => lines.push(line));
  const extensions = new Extensions({
    ...(options.jobHandlers ? { jobHandlers: options.jobHandlers } : {}),
    ...(options.providerPackages ? { providerPackages: options.providerPackages } : {}),
  });
  const sealer = new Sealer(options.keys);
  const definitions = new DefinitionStore({ db, extensions, sealer, clock: options.clock });
  const connections = new ConnectionService({
    db,
    definitions,
    sealer,
    outbound: options.outbound,
    publicOrigin: options.publicOrigin ?? "https://service.test",
    clock: options.clock,
    log,
    ...(options.admission ? { admission: options.admission } : {}),
    ...(options.metrics ? { metrics: options.metrics } : {}),
  });
  return { connections, definitions, sealer, lines };
}
