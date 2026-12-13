import { isDeepStrictEqual } from "node:util";
import type { Selectable } from "kysely";
import type { ConnectResult } from "../contracts/operator.ts";
import { isOperator, lockSiteAudiences } from "../identity/directory.ts";
import { actorOf, type Principal } from "../identity/types.ts";
import { writeAudit } from "../persistence/audit.ts";
import {
  type Db,
  isUniqueViolation,
  type Queryable,
  type Tx,
  transaction,
} from "../persistence/database.ts";
import { bumpRevision, currentRevision } from "../persistence/revision.ts";
import type { Database } from "../persistence/schema.ts";
import type { Clock } from "../platform/clock.ts";
import { type FieldError, invalid, notFound, ServiceError } from "../platform/errors.ts";
import { fieldErrorOptions, fieldErrors } from "../platform/validation.ts";
import { definitionSecretRecordId } from "../sealing/reseal.ts";
import type { Sealer } from "../sealing/sealer.ts";
import type { Extensions } from "./extensions.ts";
import { normalizeCredential, signingKey } from "./protocol.ts";
import {
  connectionNeedsAuthorization,
  invalidatePendingSetup,
  readDefinitionSecret,
  replaceConnection,
  requiredApplicationSecret,
  SECRET_PURPOSE,
} from "./store.ts";
import {
  type ConnectionDefinition,
  type Definition,
  type DefinitionView,
  SECRET_FIELDS,
  type SecretField,
} from "./types.ts";
import {
  credentialSchema,
  type DefinitionChecks,
  IN_PLACE_FIELDS,
  publicDefinition,
  secretWritesSchema,
  unknownKeyErrors,
  validateDefinition,
} from "./validation.ts";

type SecretMetadata = Pick<Selectable<Database["definition_secrets"]>, "field" | "set_at">;
type ConnectionMetadata = Pick<
  Selectable<Database["connections"]>,
  | "status"
  | "credential_expires_at"
  | "oauth_nonrenewable"
  | "credential_set_at"
  | "owner_identity_id"
  | "authorized_at"
  | "generation"
>;
type ViewMetadata = {
  secrets: SecretMetadata[];
  connections: ConnectionMetadata[];
  disconnected: number;
};

export const REVISION_CHECK_MS = 1000;
export function definitionFromRow(row: Selectable<Database["definitions"]>): ConnectionDefinition {
  return {
    ...row.configuration,
    operations: row.configuration.operations ?? {},
    audience: row.audience,
    displayName: row.display_name,
    ownership: row.ownership,
    enabled: row.enabled,
    retired: row.retired,
    generation: row.generation,
    version: row.version,
    secretGeneration: row.secret_generation,
  };
}
function columns(d: Definition) {
  return {
    configuration: JSON.stringify(d),
    display_name: d.displayName,
    ownership: d.ownership,
    audience: JSON.stringify(d.audience),
    enabled: d.enabled,
  };
}
function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw invalid([{ path: "", rule: "type:object" }]);
  return raw as Record<string, unknown>;
}
export function expectedVersion(raw: Record<string, unknown>): number {
  if (!Number.isSafeInteger(raw.expectedVersion) || (raw.expectedVersion as number) < 1)
    throw invalid([{ path: "expectedVersion", rule: "positive-integer" }]);
  return raw.expectedVersion as number;
}
function splitWrite(raw: Record<string, unknown>) {
  const { secrets, credential, expectedVersion: _v, ...definition } = raw;
  return { definition, secrets, credential };
}
type DefinitionChange =
  | { kind: "create" }
  | { kind: "patch" | "redefine"; current: ConnectionDefinition };
type PreparedWrite = {
  secrets: ReturnType<typeof secretWritesSchema.parse>;
  credential: ReturnType<typeof normalizeCredential> | null | undefined;
};
export type RedefineResult = {
  definition: DefinitionView;
  view: DefinitionView;
  generation: number;
  connectionsEnded: number;
};
/** Atomic definition and secret custody. Definition-row locks precede every connection lock. */
export class DefinitionStore {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #sealer: Sealer;
  readonly extensions: Extensions;
  #snapshot:
    | { revision: bigint; checkedAt: number; definitions: Map<string, ConnectionDefinition> }
    | undefined;
  constructor(options: { db: Db; extensions: Extensions; sealer: Sealer; clock: Clock }) {
    this.#db = options.db;
    this.extensions = options.extensions;
    this.#sealer = options.sealer;
    this.#clock = options.clock;
  }
  async current(
    options: { force?: boolean } = {},
  ): Promise<ReadonlyMap<string, ConnectionDefinition>> {
    const now = this.#clock.now().getTime(),
      cached = this.#snapshot;
    if (!options.force && cached && now - cached.checkedAt < REVISION_CHECK_MS)
      return cached.definitions;
    const revision = await currentRevision(this.#db);
    if (!options.force && cached?.revision === revision) {
      cached.checkedAt = now;
      return cached.definitions;
    }
    const loaded = await this.#db
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute(async (tx) => ({
        revision: await currentRevision(tx),
        rows: await tx.selectFrom("definitions").selectAll().execute(),
      }));
    const definitions = new Map(loaded.rows.map((row) => [row.id, definitionFromRow(row)]));
    this.#snapshot = { revision: loaded.revision, checkedAt: now, definitions };
    return definitions;
  }
  async get(id: string): Promise<ConnectionDefinition | undefined> {
    return (await this.current()).get(id);
  }
  async #sites(db: Queryable): Promise<Set<string>> {
    return new Set((await db.selectFrom("trusted_sites").select("id").execute()).map((r) => r.id));
  }
  async #validate(
    raw: Record<string, unknown>,
    tx: Queryable,
    write: ReturnType<typeof splitWrite>,
    change: DefinitionChange,
    inputErrors: FieldError[] = [],
  ): Promise<{ definition: Definition; write: PreparedWrite }> {
    const parsed = validateDefinition(raw, {
      siteIds: await this.#sites(tx),
      protocolWrite: change.kind !== "patch",
    });
    const errors = [...inputErrors, ...parsed.errors];
    let definition: Definition | undefined = parsed.definition;
    const checks = parsed.checks;
    if (checks?.operations.success) {
      let operations = checks.operations.data;
      if (change.kind === "redefine") {
        if (
          raw.operations !== undefined &&
          !isDeepStrictEqual(operations, change.current.operations ?? {})
        )
          errors.push({ path: "operations", rule: "edit-with-patch" });
        operations = Object.fromEntries(
          Object.entries(change.current.operations ?? {}).map(([name, binding]) => [
            name,
            { ...binding, enabled: false },
          ]),
        );
      } else {
        const bindings = this.extensions.validateBindings(
          {
            operations,
            ...(checks.authentication.success
              ? { authentication: checks.authentication.data }
              : {}),
            ...(checks.credentialPlacement.success
              ? { credentialPlacement: checks.credentialPlacement.data }
              : {}),
            ...(checks.ownership.success ? { ownership: checks.ownership.data } : {}),
            ...(checks.apiHosts.success ? { apiHosts: checks.apiHosts.data } : {}),
          },
          change.kind === "patch" ? change.current.operations : undefined,
        );
        errors.push(...bindings.errors);
        operations = bindings.operations;
      }
      if (definition) definition = { ...definition, operations };
    }
    const prepared = await this.#prepareWrite(
      tx,
      checks,
      write,
      change.kind === "redefine" ? change.current : undefined,
    );
    errors.push(...prepared.errors);
    if (errors.length || !definition || !prepared.write)
      throw invalid(
        errors,
        parsed.errors.length ? "The definition is invalid" : "The request is invalid",
      );
    return { definition, write: prepared.write };
  }
  async #lock(tx: Tx, id: string, version: number): Promise<ConnectionDefinition> {
    const row = await tx
      .selectFrom("definitions")
      .selectAll()
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound("definition-not-found", "No such definition");
    if (row.retired)
      throw new ServiceError(409, "definition-retired", "A retired definition cannot change");
    if (row.version !== version)
      throw new ServiceError(
        409,
        "definition-conflict",
        "The definition changed; reload it before submitting again",
      );
    return definitionFromRow(row);
  }
  async listForOperators(): Promise<DefinitionView[]> {
    return this.#db
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute(async (tx) => {
        const rows = await tx.selectFrom("definitions").selectAll().orderBy("id").execute();
        return this.#views(tx, rows.map(definitionFromRow));
      });
  }
  async viewForOperators(id: string): Promise<DefinitionView> {
    return this.#db
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute(async (tx) => {
        const row = await tx
          .selectFrom("definitions")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirst();
        if (!row) throw notFound("definition-not-found", "No such definition");
        return (await this.#views(tx, [definitionFromRow(row)], id))[0]!;
      });
  }
  async #viewById(tx: Queryable, id: string): Promise<DefinitionView> {
    const row = await tx
      .selectFrom("definitions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return (await this.#views(tx, [definitionFromRow(row)], id))[0]!;
  }
  async #views(
    tx: Queryable,
    definitions: ConnectionDefinition[],
    definitionId?: string,
  ): Promise<DefinitionView[]> {
    if (!definitions.length) return [];
    const metadata = new Map<string, ViewMetadata>(
      definitions.map(({ id }) => [id, { secrets: [], connections: [], disconnected: 0 }]),
    );
    // Full lists cover every definition in this snapshot; individual views stay scoped.
    const secretsQuery = tx
      .selectFrom("definition_secrets")
      .select(["definition_id", "field", "set_at"]);
    const secrets = await (definitionId === undefined
      ? secretsQuery
      : secretsQuery.where("definition_id", "=", definitionId)
    ).execute();
    for (const secret of secrets) metadata.get(secret.definition_id)!.secrets.push(secret);
    const connectionsQuery = tx
      .selectFrom("connections")
      .select([
        "definition_id",
        "status",
        "credential_expires_at",
        "oauth_nonrenewable",
        "credential_set_at",
        "owner_identity_id",
        "authorized_at",
        "generation",
      ])
      .where("status", "<>", "disconnected");
    const connections = await (definitionId === undefined
      ? connectionsQuery
      : connectionsQuery.where("definition_id", "=", definitionId)
    ).execute();
    for (const connection of connections)
      metadata.get(connection.definition_id)!.connections.push(connection);
    // Preserve history counts without transferring every ended connection to the process.
    const historyQuery = tx
      .selectFrom("connections")
      .select((eb) => ["definition_id", eb.fn.countAll<string>().as("count")])
      .where("status", "=", "disconnected")
      .groupBy("definition_id");
    const history = await (definitionId === undefined
      ? historyQuery
      : historyQuery.where("definition_id", "=", definitionId)
    ).execute();
    for (const row of history) metadata.get(row.definition_id)!.disconnected = Number(row.count);
    const now = this.#clock.now();
    return definitions.map((d) => this.#view(d, metadata.get(d.id)!, now));
  }
  #view(d: ConnectionDefinition, metadata: ViewMetadata, now: Date): DefinitionView {
    const { connections, disconnected } = metadata;
    const secrets = Object.fromEntries(
      SECRET_FIELDS.map((field) => {
        const found = metadata.secrets.find((r) => r.field === field);
        return [field, { set: !!found, setAt: found?.set_at.toISOString() ?? null }];
      }),
    ) as DefinitionView["secrets"];
    const shared =
      d.ownership === "shared" && d.authentication.method !== "none"
        ? connections.find((c) => c.owner_identity_id === null && c.generation === d.generation)
        : undefined;
    const credential = { set: !!shared, setAt: shared?.credential_set_at.toISOString() ?? null };
    const missing: string[] = [],
      actions: DefinitionView["setup"]["actions"] = [];
    const a = d.authentication;
    const required = requiredApplicationSecret(d);
    if (required && !secrets[required].set) missing.push(`secrets.${required}`);
    if (
      d.ownership === "shared" &&
      a.method !== "none" &&
      (!shared || connectionNeedsAuthorization(d, shared, now)) &&
      !missing.length
    )
      missing.push(a.method === "client_credentials" ? "authorization" : "credential");
    if (missing.some((p) => p.startsWith("secrets."))) actions.push("set-secrets");
    if (
      d.enabled &&
      !d.retired &&
      d.ownership === "shared" &&
      ["authorization_code", "client_credentials"].includes(a.method)
    )
      actions.push("connect");
    if (
      d.ownership === "shared" &&
      ["static", "jwt_bearer", "signed_jwt_exchange", "signed_jwt_direct", "tableau_pat"].includes(
        a.method,
      )
    )
      actions.push("set-credential");
    const connectionCounts = { connected: 0, needsAuthorization: 0, disconnected };
    for (const connection of connections) {
      if (connectionNeedsAuthorization(d, connection, now)) connectionCounts.needsAuthorization++;
      else connectionCounts.connected++;
    }
    return {
      ...publicDefinition(d),
      retired: d.retired,
      generation: d.generation,
      version: d.version,
      secrets,
      credential,
      setup: {
        state: d.retired
          ? "retired"
          : !d.enabled
            ? "disabled"
            : missing.length
              ? "needs-setup"
              : "ready",
        missing,
        actions,
      },
      connectionCounts,
    };
  }
  async #prepareWrite(
    tx: Queryable,
    checks: DefinitionChecks | undefined,
    write: ReturnType<typeof splitWrite>,
    existing?: ConnectionDefinition,
  ): Promise<{ errors: FieldError[]; write?: PreparedWrite }> {
    const errors: FieldError[] = [];
    const rawSecrets = write.secrets === undefined ? {} : write.secrets;
    const secrets = secretWritesSchema.safeParse(rawSecrets, fieldErrorOptions);
    if (!secrets.success) errors.push(...fieldErrors(secrets.error, "secrets"));
    const authentication = checks?.authentication.success ? checks.authentication.data : undefined;
    const placement = checks?.credentialPlacement.success
      ? checks.credentialPlacement.data
      : undefined;
    const credentialInput =
      write.credential === undefined || write.credential === null
        ? { success: true as const, data: write.credential }
        : credentialSchema.safeParse(write.credential, fieldErrorOptions);
    let credential: PreparedWrite["credential"];
    let credentialValid = credentialInput.success;
    if (!credentialInput.success) errors.push(...fieldErrors(credentialInput.error, "credential"));
    else if (credentialInput.data === undefined || credentialInput.data === null)
      credential = credentialInput.data;
    else if (
      authentication &&
      (credentialInput.data.kind !== "import" || checks?.credentialImport.success) &&
      (authentication.method !== "static" ||
        (placement && (placement.kind !== "webhook-url" || checks?.apiHosts.success)))
    ) {
      try {
        credential = normalizeCredential(
          {
            authentication,
            ...(placement ? { credentialPlacement: placement } : {}),
            ...(checks?.apiHosts.success ? { apiHosts: checks.apiHosts.data } : {}),
            ...(checks?.credentialImport.success
              ? { credentialImport: checks.credentialImport.data }
              : {}),
          },
          credentialInput.data,
          this.#clock.now(),
        );
      } catch (error) {
        if (!(error instanceof ServiceError) || error.code !== "invalid-request" || !error.fields)
          throw error;
        credentialValid = false;
        errors.push(...error.fields);
      }
    } else credentialValid = false;
    if (
      write.credential !== undefined &&
      authentication &&
      checks?.ownership.success &&
      (checks.ownership.data !== "shared" || authentication.method === "none")
    )
      errors.push({ path: "credential", rule: "shared-credential-only" });
    if (checks && rawSecrets && typeof rawSecrets === "object" && !Array.isArray(rawSecrets)) {
      for (const field of SECRET_FIELDS) {
        const supplied = secretWritesSchema.shape[field].safeParse(
          (rawSecrets as Record<string, unknown>)[field],
        );
        if (!supplied.success) continue;
        let value = supplied.data;
        if (
          field === "signingPrivateKey" &&
          value === undefined &&
          existing &&
          authentication &&
          placement &&
          requiredApplicationSecret({ authentication, credentialPlacement: placement }) ===
            "signingPrivateKey"
        )
          value = await readDefinitionSecret(tx, this.#sealer, existing.id, field);
        if (value === undefined || value === null) continue;
        if (field === "clientSecret") {
          if (
            authentication &&
            placement &&
            requiredApplicationSecret({ authentication, credentialPlacement: placement }) !==
              "clientSecret"
          )
            errors.push({ path: `secrets.${field}`, rule: "not-used-by-method" });
          if (placement?.kind === "plaid-item" && !/^[\x21-\x7e]{1,512}$/.test(value))
            errors.push({ path: "secrets.clientSecret", rule: "plaid-application-secret" });
        }
        if (field === "signingPrivateKey" && authentication) {
          if (
            !("clientAuthentication" in authentication) ||
            authentication.clientAuthentication.method !== "private_key_jwt"
          )
            errors.push({ path: `secrets.${field}`, rule: "not-used-by-method" });
          else {
            try {
              signingKey(value, authentication.clientAuthentication.jwt.algorithm);
            } catch {
              errors.push({ path: `secrets.${field}`, rule: "supported-signing-key" });
            }
          }
        }
        if (field === "signingSecret" && checks.webhook.success && !checks.webhook.data)
          errors.push({ path: `secrets.${field}`, rule: "webhook-not-configured" });
      }
    }
    if (!checks || !secrets.success || !credentialValid || errors.length) return { errors };
    return { errors, write: { secrets: secrets.data, credential } };
  }
  async #writeSecrets(
    tx: Tx,
    d: ConnectionDefinition,
    write: PreparedWrite,
    actor: string,
  ): Promise<void> {
    const { credential } = write;
    // All inputs validate before the first write; the caller transaction also protects rollback.
    const changed = SECRET_FIELDS.filter((field) => write.secrets[field] !== undefined);
    const now = this.#clock.now();
    for (const field of changed) {
      const value = write.secrets[field];
      if (value === null)
        await tx
          .deleteFrom("definition_secrets")
          .where("definition_id", "=", d.id)
          .where("field", "=", field)
          .execute();
      else {
        const sealed = JSON.stringify(
          this.#sealer.seal(
            SECRET_PURPOSE[field],
            definitionSecretRecordId(d.id, field),
            value as string,
          ),
        );
        await tx
          .insertInto("definition_secrets")
          .values({ definition_id: d.id, field, sealed, set_at: now })
          .onConflict((oc) =>
            oc.columns(["definition_id", "field"]).doUpdateSet({ sealed, set_at: now }),
          )
          .execute();
      }
    }
    if (credential === null) {
      await endConnections(tx, d.id, "credential-cleared", now);
      await invalidatePendingSetup(tx, d.id, { kind: "shared" });
    } else if (credential !== undefined) {
      const existing = await tx
        .selectFrom("connections")
        .select(["id", "credential_generation"])
        .where("definition_id", "=", d.id)
        .where("owner_identity_id", "is", null)
        .where("status", "<>", "disconnected")
        .forUpdate()
        .executeTakeFirst();
      if (existing)
        await tx
          .updateTable("connections")
          .set({
            sealed: JSON.stringify(
              this.#sealer.seal("credential", existing.id, JSON.stringify({ input: credential })),
            ),
            scopes: JSON.stringify(d.scopes),
            credential_generation: existing.credential_generation + 1,
            credential_set_at: now,
            credential_expires_at:
              credential.kind === "aws" && credential.expiresAt
                ? new Date(credential.expiresAt)
                : null,
            disconnect_reason: null,
            status: "connected",
            authorized_at: now,
            updated_at: now,
            account: null,
            account_name: null,
          })
          .where("id", "=", existing.id)
          .execute();
      else
        await replaceConnection(tx, this.#sealer, {
          definition: d,
          ownerIdentityId: null,
          credential: { input: credential },
          account: null,
          scopes: d.scopes,
          now,
        });
    }
    if (changed.length)
      await tx
        .updateTable("definitions")
        .set({ secret_generation: d.secretGeneration + 1 })
        .where("id", "=", d.id)
        .execute();
    if (changed.length || write.credential !== undefined)
      await writeAudit(tx, {
        actor,
        action: "definition.secret",
        target: d.id,
        detail: { fields: changed, credentialChanged: write.credential !== undefined },
      });
  }
  async #initializeMachine(tx: Tx, d: ConnectionDefinition): Promise<string | undefined> {
    if (d.authentication.method !== "client_credentials") return;
    const required = requiredApplicationSecret(d);
    if (required && !(await readDefinitionSecret(tx, this.#sealer, d.id, required))) return;
    return replaceConnection(tx, this.#sealer, {
      definition: d,
      ownerIdentityId: null,
      credential: {},
      account: null,
      scopes: d.scopes,
      now: this.#clock.now(),
    });
  }
  async connectMachine(
    tx: Tx,
    principal: Principal,
    id: string,
  ): Promise<Extract<ConnectResult, { kind: "connected" }>> {
    const row = await tx
      .selectFrom("definitions")
      .selectAll()
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound("definition-not-found", "No such definition");
    if (!row.enabled || row.retired)
      throw new ServiceError(403, "definition-disabled", "The definition is disabled");
    const d = definitionFromRow(row);
    if (d.ownership !== "shared")
      throw new ServiceError(
        409,
        "personal-definition",
        "The definition uses personal connections",
      );
    if (d.authentication.method !== "client_credentials")
      throw new ServiceError(
        409,
        "connect-not-supported",
        "The definition does not use machine authorization",
      );
    if (
      principal.kind !== "operator" ||
      !(await isOperator(tx, principal.identity, { hold: true }))
    )
      throw new ServiceError(403, "operator-required", "Operator access is required");
    const connectionId = await this.#initializeMachine(tx, d);
    if (!connectionId)
      throw invalid([{ path: `secrets.${requiredApplicationSecret(d)}`, rule: "required" }]);
    await writeAudit(tx, { actor: actorOf(principal), action: "connection.connect", target: id });
    return { kind: "connected", definitionId: id, connectionId };
  }
  async create(actor: string, raw: unknown): Promise<DefinitionView> {
    const input = object(raw),
      write = splitWrite(input);
    if (input.expectedVersion !== undefined)
      throw invalid([{ path: "expectedVersion", rule: "not-used-on-create" }]);
    let view: DefinitionView;
    try {
      view = await transaction(this.#db, async (tx) => {
        await lockSiteAudiences(tx);
        const { definition: d, write: prepared } = await this.#validate(
          write.definition,
          tx,
          write,
          { kind: "create" },
        );
        const row = await tx
          .insertInto("definitions")
          .values({ id: d.id, ...columns(d), updated_at: this.#clock.now() })
          .returningAll()
          .executeTakeFirstOrThrow();
        const created = definitionFromRow(row);
        await this.#writeSecrets(tx, created, prepared, actor);
        if (write.credential !== null) await this.#initializeMachine(tx, created);
        await bumpRevision(tx);
        await writeAudit(tx, {
          actor,
          action: "definition.create",
          target: d.id,
          detail: { method: d.authentication.method },
        });
        return this.#viewById(tx, d.id);
      });
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ServiceError(409, "definition-exists", "That definition ID exists or existed");
      throw error;
    }
    this.#snapshot = undefined;
    return view;
  }
  async patch(actor: string, id: string, raw: unknown): Promise<DefinitionView> {
    const input = object(raw),
      version = expectedVersion(input),
      write = splitWrite(input);
    const inputErrors = unknownKeyErrors(input, IN_PLACE_FIELDS);
    const view = await transaction(this.#db, async (tx) => {
      await lockSiteAudiences(tx);
      const current = await this.#lock(tx, id, version);
      const changes = Object.fromEntries(
        Object.entries(write.definition).filter(([key]) => IN_PLACE_FIELDS.has(key)),
      );
      const merged = { ...publicDefinition(current), ...changes };
      if (merged.reauthorizationInterval === null) delete merged.reauthorizationInterval;
      const { definition: d, write: prepared } = await this.#validate(
        merged,
        tx,
        write,
        { kind: "patch", current },
        inputErrors,
      );
      // Compare effective binding state only after validating the caller's version and options.
      if (
        Object.keys(write.definition).length === 1 &&
        Object.hasOwn(write.definition, "operations") &&
        write.secrets === undefined &&
        write.credential === undefined &&
        isDeepStrictEqual(d.operations, current.operations)
      )
        return this.#viewById(tx, id);
      await this.#writeSecrets(tx, { ...current, ...d }, prepared, actor);
      await tx
        .updateTable("definitions")
        .set({
          ...columns(d),
          version: version + 1,
          updated_at: this.#clock.now(),
        })
        .where("id", "=", id)
        .execute();
      await bumpRevision(tx);
      await writeAudit(tx, { actor, action: "definition.update", target: id });
      return this.#viewById(tx, id);
    });
    this.#snapshot = undefined;
    return view;
  }
  async setSecrets(actor: string, id: string, raw: unknown): Promise<DefinitionView> {
    const input = object(raw);
    const errors = unknownKeyErrors(input, new Set(["expectedVersion", "secrets", "credential"]));
    if (errors.length) throw invalid(errors);
    if (
      input.credential === undefined &&
      (!input.secrets || typeof input.secrets !== "object" || !Object.keys(input.secrets).length)
    )
      throw invalid([{ path: "", rule: "secret-mutation-required" }]);
    return this.patch(actor, id, input);
  }
  async redefine(actor: string, id: string, raw: unknown): Promise<RedefineResult> {
    const input = object(raw),
      version = expectedVersion(input),
      write = splitWrite(input);
    if (write.definition.id !== undefined && write.definition.id !== id)
      throw invalid([{ path: "id", rule: "matches-path" }]);
    const result = await transaction(this.#db, async (tx) => {
      await lockSiteAudiences(tx);
      const existing = await this.#lock(tx, id, version);
      const { definition: d, write: prepared } = await this.#validate(
        { ...write.definition, id },
        tx,
        write,
        { kind: "redefine", current: existing },
      );
      const now = this.#clock.now();
      const generation = existing.generation + 1;
      const updated = await tx
        .updateTable("definitions")
        .set({
          ...columns(d),
          generation,
          version: version + 1,
          updated_at: now,
        })
        .where("id", "=", id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const connectionsEnded = await endConnections(tx, id, "redefined", now);
      await failPendingConnects(tx, id);
      const redefined = definitionFromRow(updated);
      await this.#writeSecrets(tx, redefined, prepared, actor);
      if (write.credential !== null) await this.#initializeMachine(tx, redefined);
      await bumpRevision(tx);
      await writeAudit(tx, {
        actor,
        action: "definition.redefine",
        target: id,
        detail: { generation, connectionsEnded },
      });
      return { generation, connectionsEnded, view: await this.#viewById(tx, id) };
    });
    this.#snapshot = undefined;
    return { definition: result.view, ...result };
  }
  async retire(
    actor: string,
    id: string,
    raw: unknown,
  ): Promise<{ view: DefinitionView; connectionsEnded: number }> {
    const version = expectedVersion(object(raw));
    const result = await transaction(this.#db, async (tx) => {
      await this.#lock(tx, id, version);
      const now = this.#clock.now();
      await tx
        .updateTable("definitions")
        .set({
          enabled: false,
          retired: true,
          version: version + 1,
          retired_at: now,
          updated_at: now,
        })
        .where("id", "=", id)
        .execute();
      const ended = await endConnections(tx, id, "retired", now);
      await tx.deleteFrom("definition_secrets").where("definition_id", "=", id).execute();
      await failPendingConnects(tx, id);
      await bumpRevision(tx);
      await writeAudit(tx, {
        actor,
        action: "definition.retire",
        target: id,
        detail: { connectionsEnded: ended },
      });
      return { connectionsEnded: ended, view: await this.#viewById(tx, id) };
    });
    this.#snapshot = undefined;
    return result;
  }
}
export async function endConnections(
  tx: Tx,
  id: string,
  reason: string,
  now: Date,
): Promise<number> {
  const result = await tx
    .updateTable("connections")
    .set({
      status: "disconnected",
      sealed: null,
      disconnected_at: now,
      disconnect_reason: reason,
      updated_at: now,
    })
    .where("definition_id", "=", id)
    .where("status", "<>", "disconnected")
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}
async function failPendingConnects(tx: Tx, id: string): Promise<void> {
  await tx
    .updateTable("connect_transactions")
    .set({ status: "failed", failure: "definition-changed", pkce_verifier: null })
    .where("definition_id", "=", id)
    .where("status", "=", "pending")
    .execute();
}
