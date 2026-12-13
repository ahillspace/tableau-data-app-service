import { createHmac } from "node:crypto";
import { type Selectable, sql } from "kysely";
import type { ConnectResult } from "../contracts/operator.ts";
import { type Admission, InstallationAdmission } from "../identity/admission.ts";
import { isOperator } from "../identity/directory.ts";
import { actorOf, identityKey, type Principal, type SignInSession } from "../identity/types.ts";
import { writeAudit } from "../persistence/audit.ts";
import { type Db, type Tx, transaction } from "../persistence/database.ts";
import type { Database } from "../persistence/schema.ts";
import type { Clock } from "../platform/clock.ts";
import { invalid, notFound, ServiceError } from "../platform/errors.ts";
import type { Log } from "../platform/log.ts";
import type { Outbound } from "../platform/outbound.ts";
import { hashToken, pkceChallenge, randomToken } from "../platform/secrets.ts";
import type { Sealer } from "../sealing/sealer.ts";
import { type DefinitionStore, definitionFromRow } from "./definitions.ts";
import type { Account, ExtensionContext } from "./extensions.ts";
import { selectApiHost } from "./hosts.ts";
import {
  configuredRequest,
  createJwt,
  normalizeCredential,
  readTokens,
  type TokenExchange,
  type TokenResponse,
  tokenRequest,
} from "./protocol.ts";
import { firstText } from "./selectors.ts";
import {
  type ConnectionSlot,
  connectionAuthorizationReason,
  connectionNeedsAuthorization,
  invalidatePendingSetup,
  leaseFor,
  openCredential,
  readDefinitionSecret,
  replaceConnection,
  requiredApplicationSecret,
  sealCredential,
} from "./store.ts";
import { signInTableau, signOutTableau } from "./tableau-pat.ts";
import type {
  ConnectionDefinition,
  CredentialLease,
  DefinitionView,
  StoredCredential,
  Webhook,
} from "./types.ts";

const REFRESH_SKEW_MS = 60_000;
const TOKEN_TIMEOUT_MS = 30_000;
const CONNECT_TRANSACTION_MS = 10 * 60_000;
export type ConnectionStatus = "connected" | "needs-authorization" | "not-connected";
export type AppDefinition = {
  id: string;
  displayName: string;
  method: string;
  ownership: "shared" | "personal";
  setup: { oauth: boolean; credential: boolean };
  status: ConnectionStatus;
  account: Account | null;
  authorizedAt: string | null;
  scopes: string[];
};
function appDefinitionView(
  d: ConnectionDefinition,
  row:
    | Pick<
        Selectable<Database["connections"]>,
        | "status"
        | "authorized_at"
        | "credential_expires_at"
        | "oauth_nonrenewable"
        | "account"
        | "account_name"
        | "scopes"
      >
    | undefined,
  now: Date,
): AppDefinition {
  return {
    id: d.id,
    displayName: d.displayName,
    method: d.authentication.method,
    ownership: d.ownership,
    setup: {
      oauth: d.ownership === "personal" && d.authentication.method === "authorization_code",
      credential:
        d.ownership === "personal" &&
        [
          "static",
          "jwt_bearer",
          "signed_jwt_exchange",
          "signed_jwt_direct",
          "tableau_pat",
        ].includes(d.authentication.method),
    },
    status:
      d.authentication.method === "none"
        ? "connected"
        : row
          ? connectionNeedsAuthorization(d, row, now)
            ? "needs-authorization"
            : "connected"
          : "not-connected",
    account: row?.account ? { id: row.account, name: row.account_name } : null,
    authorizedAt: row?.authorized_at.toISOString() ?? null,
    scopes: row?.scopes ?? [],
  };
}

export type ConnectionRecord = {
  id: string;
  definitionId: string;
  generation: number;
  credentialGeneration: number;
  credential: { set: boolean; setAt: string | null };
  owner: string | null;
  ownerIdentity: {
    deploymentId: string;
    siteId: string;
    userId: string;
    siteContentUrl: string;
    userName: string;
  } | null;
  status: "connected" | "needs-authorization" | "disconnected";
  account: Account | null;
  scopes: string[];
  authorizedAt: string;
  credentialExpiresAt: string | null;
  disconnectedAt: string | null;
  disconnectReason: string | null;
};
export type ConnectionsOptions = {
  db: Db;
  admission?: Admission;
  definitions: DefinitionStore;
  sealer: Sealer;
  outbound: Outbound;
  publicOrigin: string;
  clock: Clock;
  log: Log;
  metrics?: {
    recordCredentialFailure(definitionId: string, operation: "refresh" | "exchange"): void;
  };
};
export type CheckoutCaller = Pick<Principal, "identityId" | "trustedSiteId">;
export function checkoutError(code: string): ServiceError {
  const messages: Record<string, string> = {
    "definition-not-found": "No such definition",
    "definition-disabled": "The definition is disabled",
    "not-in-audience": "Your Tableau site cannot use this definition",
    "not-connected": "There is no connection for this definition",
    "needs-authorization": "The connection needs authorization again",
  };
  return new ServiceError(
    code === "definition-not-found" ? 404 : 403,
    code,
    messages[code] ?? "Checkout failed",
    { upstream: "not-sent" },
  );
}
function changed(): ServiceError {
  return new ServiceError(
    409,
    "definition-changed",
    "The definition or setup changed; start again",
  );
}
function connectInvalid(): ServiceError {
  return new ServiceError(
    400,
    "connect-transaction-invalid",
    "This connect transaction expired or has already been used",
  );
}
function mismatch(): ServiceError {
  return new ServiceError(
    403,
    "identity-mismatch",
    "Sign in with the identity that started this connection",
  );
}
function uuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** Connection custody and one finite protocol engine, independent of catalog/provider names. */
export class ConnectionService {
  readonly admission: Admission;
  readonly #db: Db;
  readonly #definitions: DefinitionStore;
  readonly #sealer: Sealer;
  readonly #outbound: Outbound;
  readonly #origin: string;
  readonly #clock: Clock;
  readonly #log: Log;
  readonly #metrics: ConnectionsOptions["metrics"];
  constructor(options: ConnectionsOptions) {
    this.admission = options.admission ?? new InstallationAdmission(options);
    this.#db = options.db;
    this.#definitions = options.definitions;
    this.#sealer = options.sealer;
    this.#outbound = options.outbound;
    this.#origin = options.publicOrigin;
    this.#clock = options.clock;
    this.#log = options.log;
    this.#metrics = options.metrics;
  }
  get callbackUri(): string {
    return `${this.#origin}/v1/oauth/callback`;
  }
  get definitions(): DefinitionStore {
    return this.#definitions;
  }
  extensionContext(
    definition: ConnectionDefinition,
    signal: AbortSignal,
    owner: CheckoutCaller,
  ): ExtensionContext {
    return {
      fetch: this.#outbound.fetcher(definition.privateHosts, signal, () =>
        this.admission.require(owner),
      ),
      signal,
    };
  }
  async #live(id: string): Promise<ConnectionDefinition> {
    const row = await this.#db
      .selectFrom("definitions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw checkoutError("definition-not-found");
    if (!row.enabled || row.retired) throw checkoutError("definition-disabled");
    return definitionFromRow(row);
  }
  /** Setup can be rolled back if it waited for a concurrent edit past the decision deadline. */
  async #publishSetup<T>(owner: CheckoutCaller, write: (tx: Tx) => Promise<T>): Promise<T> {
    return this.admission.withGrant(owner, async (tx, until) => {
      const value = await write(tx);
      if (until && until <= this.#clock.now()) await this.admission.require(owner, tx);
      return value;
    });
  }

  async checkout(
    principal: CheckoutCaller,
    id: string,
    signal = new AbortController().signal,
    requestedHost?: string,
    expectedGeneration?: number,
  ): Promise<CredentialLease> {
    let admittedUntil: Date | undefined;
    const expired = () => admittedUntil !== undefined && admittedUntil <= this.#clock.now();
    let pending: { connectionId: string; cacheKey: string; exchange: TokenExchange } | undefined;
    const result = await this.admission.withGrant(principal, async (tx, until) => {
      admittedUntil = until;
      await sql`select set_config('lock_timeout', '45000ms', true), set_config('idle_in_transaction_session_timeout', '45000ms', true)`.execute(
        tx,
      );
      const checkOwner = async () => {
        const owner = await this.admission.requireStored(
          principal.identityId,
          principal.trustedSiteId,
          tx,
        );
        admittedUntil = owner.admittedUntil;
      };
      const stored = await tx
        .selectFrom("definitions")
        .selectAll()
        .where("id", "=", id)
        .forShare()
        .executeTakeFirst();
      if (!stored) throw checkoutError("definition-not-found");
      const d = definitionFromRow(stored),
        auth = d.authentication;
      if (!d.enabled || d.retired) throw checkoutError("definition-disabled");
      if (!d.audience.includes(principal.trustedSiteId)) throw checkoutError("not-in-audience");
      if (expectedGeneration !== undefined && d.generation !== expectedGeneration) throw changed();
      signal.throwIfAborted();
      if (auth.method === "none") return { lease: leaseFor(d, null, null) };
      let query = tx
        .selectFrom("connections")
        .selectAll()
        .where("definition_id", "=", id)
        .where("generation", "=", d.generation)
        .where("status", "<>", "disconnected");
      query =
        d.ownership === "shared"
          ? query.where("owner_identity_id", "is", null)
          : query.where("owner_identity_id", "=", principal.identityId);
      const row = await query.forUpdate().executeTakeFirst();
      if (!row?.sealed) throw checkoutError("not-connected");
      const now = this.#clock.now();
      if (row.status === "needs-authorization") throw checkoutError("needs-authorization");
      const reason = connectionAuthorizationReason(d, row, now);
      if (reason) {
        await tx
          .updateTable("connections")
          .set({
            status: "needs-authorization",
            disconnect_reason: reason,
            updated_at: now,
          })
          .where("id", "=", row.id)
          .execute();
        return { rejected: true };
      }
      let credential = openCredential(this.#sealer, row.id, row.sealed);
      let scopes = auth.method === "authorization_code" ? row.scopes : d.scopes;
      let account: Account | null = null;
      if (auth.method === "static") {
        const kind = d.credentialPlacement.kind;
        if (kind === "meta-app-secret-proof" || kind === "plaid-item") {
          const secret = await readDefinitionSecret(tx, this.#sealer, id, "clientSecret");
          if (!secret)
            throw new ServiceError(
              409,
              "credential-unavailable",
              "The application secret is not set",
              { upstream: "not-sent" },
            );
          if (credential.input?.kind !== "token")
            throw new ServiceError(
              409,
              "credential-incomplete",
              "The connection access token is not set",
              { upstream: "not-sent" },
            );
          const value =
            kind === "meta-app-secret-proof"
              ? createHmac("sha256", secret).update(credential.input.value, "utf8").digest("hex")
              : secret;
          return {
            lease: leaseFor(d, row.id, credential, () => this.#clock.now(), { kind, value }),
          };
        }
        return { lease: leaseFor(d, row.id, credential, () => this.#clock.now()) };
      }
      const generated = auth.method !== "authorization_code";
      const selectedOrigin =
        auth.method === "signed_jwt_direct" && typeof auth.jwt.audience !== "string"
          ? selectApiHost(d.apiHosts, requestedHost).url.origin
          : undefined;
      const cacheKey = JSON.stringify([
        d.generation,
        d.secretGeneration,
        row.credential_generation,
        [...new Set(d.scopes)].sort(),
        auth.method === "signed_jwt_direct"
          ? typeof auth.jwt.audience === "string"
            ? auth.jwt.audience
            : selectedOrigin
          : auth.method === "jwt_bearer"
            ? auth.jwt.audience
            : "",
      ]);
      // A refresh releases the locks. Resume only against the same credential and definition.
      if (pending && (pending.connectionId !== row.id || pending.cacheKey !== cacheKey))
        throw changed();
      const tokenLifetimeMs = credential.expiresAt
        ? Math.max(0, Date.parse(credential.expiresAt) - row.updated_at.getTime())
        : 0;
      const valid =
        auth.method === "tableau_pat"
          ? Boolean(
              credential.accessToken &&
                credential.cacheUntil &&
                Date.parse(credential.cacheUntil) > now.getTime(),
            )
          : credential.expiresAt
            ? Date.parse(credential.expiresAt) -
                Math.min(
                  REFRESH_SKEW_MS,
                  tokenLifetimeMs / 10,
                  "jwt" in auth ? (auth.jwt.ttlSeconds * 1000) / 10 : Number.POSITIVE_INFINITY,
                ) >
              now.getTime()
            : !!credential.accessToken;
      if ((!generated || credential.derivedKey === cacheKey) && valid)
        return { lease: this.#sessionLease(d, row.id, credential) };
      const refresh = auth.method === "authorization_code";
      if (refresh && !credential.refreshToken) {
        if (
          credential.accessToken &&
          (!credential.expiresAt || Date.parse(credential.expiresAt) > now.getTime())
        )
          return { lease: this.#sessionLease(d, row.id, credential) };
        await tx
          .updateTable("connections")
          .set({ status: "needs-authorization", disconnect_reason: "expired", updated_at: now })
          .where("id", "=", row.id)
          .execute();
        return { rejected: true };
      }
      const operation = refresh ? "refresh" : "exchange";
      signal.throwIfAborted();
      try {
        if (auth.method === "tableau_pat") {
          if (credential.input?.kind !== "tableau-pat") throw checkoutError("not-connected");
          if (expired()) await checkOwner();
          const session = await signInTableau(
            this.#outbound,
            d,
            auth,
            credential.input,
            AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]),
          );
          if (!session) return this.#rejectGrant(tx, id, row.id, operation);
          account = { id: session.userId, name: null };
          credential = {
            input: credential.input,
            accessToken: session.token,
            derivedKey: cacheKey,
            cacheUntil: new Date(
              this.#clock.now().getTime() + auth.sessionCacheSeconds * 1000,
            ).toISOString(),
          };
        } else if (auth.method === "signed_jwt_direct") {
          if (credential.input?.kind !== "jwt") throw checkoutError("not-connected");
          credential = {
            ...credential,
            accessToken: createJwt(
              auth.jwt,
              credential.input.privateKey,
              credential.input,
              d.scopes,
              selectedOrigin,
              now,
            ),
            expiresAt: new Date(
              Math.floor(now.getTime() / 1000) * 1000 + auth.jwt.ttlSeconds * 1000,
            ).toISOString(),
            derivedKey: cacheKey,
          };
        } else {
          let parameters: Record<string, string>;
          if (refresh)
            parameters = {
              grant_type: "refresh_token",
              refresh_token: credential.refreshToken as string,
              ...(auth.method === "authorization_code" && auth.refreshRedirectUri
                ? { redirect_uri: this.callbackUri }
                : {}),
            };
          else if (auth.method === "client_credentials")
            parameters = {
              grant_type: "client_credentials",
              ...(d.scopes.length
                ? { [auth.scopeParameter.name]: d.scopes.join(auth.scopeParameter.separator) }
                : {}),
            };
          else if (auth.method === "jwt_bearer" || auth.method === "signed_jwt_exchange") {
            if (credential.input?.kind !== "jwt") throw checkoutError("not-connected");
            parameters = {
              ...(auth.method === "jwt_bearer"
                ? { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer" }
                : {}),
              assertion: createJwt(
                auth.jwt,
                credential.input.privateKey,
                credential.input,
                d.scopes,
                undefined,
                now,
              ),
            };
          } else throw checkoutError("not-connected");
          const secrets = {
            clientSecret: await readDefinitionSecret(tx, this.#sealer, id, "clientSecret"),
            signingPrivateKey: await readDefinitionSecret(
              tx,
              this.#sealer,
              id,
              "signingPrivateKey",
            ),
          };
          let response: TokenResponse;
          try {
            const outbound: Pick<Outbound, "request"> = {
              request: async (url, init) => {
                if (expired()) await checkOwner();
                return this.#outbound.request(url, init);
              },
            };
            // Retain only the unsent step and its original timeout across an admission refresh.
            response = pending
              ? await pending.exchange(outbound)
              : await tokenRequest(
                  outbound,
                  d,
                  secrets,
                  parameters,
                  refresh,
                  now,
                  AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]),
                  (exchange) => {
                    pending = { connectionId: row.id, cacheKey, exchange };
                  },
                );
          } catch (error) {
            if (error instanceof ServiceError && error.upstream === "not-sent") throw error;
            throw new ServiceError(
              502,
              `${operation}-uncertain`,
              "The credential operation may have reached the provider",
              { upstream: "not-sent" },
            );
          }
          const config =
            refresh && auth.method === "authorization_code"
              ? (auth.refreshResponse ?? auth.response)
              : auth.response;
          const reading = readTokens(config, response, this.#clock.now());
          if (reading.kind === "error") {
            if (reading.rejectsGrant) return this.#rejectGrant(tx, id, row.id, operation);
            throw new ServiceError(
              502,
              `${operation}-${reading.definitive ? "failed" : "uncertain"}`,
              reading.definitive
                ? "The provider refused the credential operation"
                : "The credential operation outcome is unknown",
              { upstream: "not-sent" },
            );
          }
          credential = {
            ...reading.credential,
            ...(credential.input === undefined ? {} : { input: credential.input }),
            ...(reading.credential.refreshToken === undefined &&
            credential.refreshToken !== undefined
              ? { refreshToken: credential.refreshToken }
              : {}),
            ...(generated ? { derivedKey: cacheKey } : {}),
          };
          scopes = reading.scopes ?? scopes;
          if (generated) account = reading.account;
        }
        await tx
          .updateTable("connections")
          .set({
            sealed: JSON.stringify(sealCredential(this.#sealer, row.id, credential)),
            scopes: JSON.stringify(scopes),
            ...(account ? { account: account.id, account_name: account.name } : {}),
            credential_expires_at: credential.expiresAt ? new Date(credential.expiresAt) : null,
            oauth_nonrenewable: auth.method === "authorization_code" && !credential.refreshToken,
            updated_at: this.#clock.now(),
          })
          .where("id", "=", row.id)
          .execute();
        return { lease: this.#sessionLease(d, row.id, credential) };
      } catch (error) {
        if (
          !(
            error instanceof ServiceError &&
            (error.code === "admission-unavailable" || error.code === "admission-denied")
          )
        )
          this.#failure(id, operation);
        throw error;
      }
    });
    if (!("lease" in result) || !result.lease) throw checkoutError("needs-authorization");
    // A provider may have rotated the token while access expired. Commit that rotation
    // before checking whether this caller can still receive the lease.
    if (expired()) await this.admission.require(principal);
    return result.lease;
  }
  async #rejectGrant(
    tx: Tx,
    definitionId: string,
    connectionId: string,
    operation: "refresh" | "exchange",
  ) {
    await tx
      .updateTable("connections")
      .set({
        status: "needs-authorization",
        disconnect_reason: `${operation}-rejected`,
        updated_at: this.#clock.now(),
      })
      .where("id", "=", connectionId)
      .execute();
    this.#failure(definitionId, operation);
    return { rejected: true } as const;
  }
  #sessionLease(
    d: ConnectionDefinition,
    id: string,
    credential: StoredCredential,
  ): CredentialLease {
    const lease = leaseFor(d, id, credential);
    if (d.authentication.method !== "tableau_pat" || !credential.accessToken) return lease;
    // A delayed 401 from another replica may arrive after a replacement session was acquired.
    const { accessToken, derivedKey } = credential;
    lease.rejectSession = async () =>
      transaction(this.#db, async (tx) => {
        const row = await tx
          .selectFrom("connections")
          .select("sealed")
          .where("id", "=", id)
          .where("status", "=", "connected")
          .forUpdate()
          .executeTakeFirst();
        if (!row?.sealed) return;
        const current = openCredential(this.#sealer, id, row.sealed);
        if (
          current.accessToken !== accessToken ||
          current.derivedKey !== derivedKey ||
          current.input?.kind !== "tableau-pat"
        )
          return;
        await tx
          .updateTable("connections")
          .set({
            sealed: JSON.stringify(sealCredential(this.#sealer, id, { input: current.input })),
            updated_at: this.#clock.now(),
          })
          .where("id", "=", id)
          .execute();
      });
    return lease;
  }
  #failure(id: string, operation: "refresh" | "exchange"): void {
    try {
      this.#metrics?.recordCredentialFailure(id, operation);
    } catch {}
  }
  async listForApp(principal: Principal): Promise<AppDefinition[]> {
    return (await this.appDefinitions(principal)).map(({ view }) => view);
  }

  /** One authoritative snapshot of visible definitions and the caller's own connection readiness. */
  async appDefinitions(principal: Principal, id?: string) {
    return this.#db
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute(async (tx) => {
        let query = tx
          .selectFrom("definitions")
          .selectAll()
          .where("enabled", "=", true)
          .where("retired", "=", false)
          .where("audience", "@>", JSON.stringify([principal.trustedSiteId]) as never);
        if (id !== undefined) query = query.where("id", "=", id);
        const definitions = (await query.orderBy("id").execute()).map(definitionFromRow);
        if (definitions.length === 0) return [];
        const rows = await tx
          .selectFrom("connections")
          .select([
            "definition_id",
            "generation",
            "owner_identity_id",
            "status",
            "account",
            "account_name",
            "authorized_at",
            "credential_expires_at",
            "oauth_nonrenewable",
            "scopes",
          ])
          .where(
            "definition_id",
            "in",
            definitions.map((d) => d.id),
          )
          .where("status", "<>", "disconnected")
          .where((eb) =>
            eb.or([
              eb("owner_identity_id", "is", null),
              eb("owner_identity_id", "=", principal.identityId),
            ]),
          )
          .execute();
        const secrets = await tx
          .selectFrom("definition_secrets")
          .select(["definition_id", "field"])
          .where(
            "definition_id",
            "in",
            definitions.map((definition) => definition.id),
          )
          .execute();
        const now = this.#clock.now();
        return definitions.map((definition) => {
          const d = definition;
          const row = rows.find(
            (c) =>
              c.definition_id === d.id &&
              c.generation === d.generation &&
              (d.ownership === "shared"
                ? c.owner_identity_id === null
                : c.owner_identity_id === principal.identityId),
          );
          const view = appDefinitionView(d, row, now);
          const required = requiredApplicationSecret(d);
          const operatorSetupRequired =
            !!required &&
            !secrets.some((secret) => secret.definition_id === d.id && secret.field === required);
          return { definition, view, operatorSetupRequired };
        });
      });
  }
  startConnect(
    principal: Principal,
    id: string,
    mode: "personal",
  ): Promise<Extract<ConnectResult, { kind: "redirect" }>>;
  startConnect(
    principal: Principal,
    id: string,
    mode: "personal" | "shared",
  ): Promise<ConnectResult>;
  async startConnect(
    principal: Principal,
    id: string,
    mode: "personal" | "shared",
  ): Promise<ConnectResult> {
    const d = await this.#live(id);
    if (d.ownership !== mode)
      throw new ServiceError(
        409,
        mode === "shared" ? "personal-definition" : "shared-definition",
        "The definition uses a different connection ownership mode",
      );
    if (mode === "personal" && !d.audience.includes(principal.trustedSiteId))
      throw checkoutError("not-in-audience");
    if (mode === "shared" && d.authentication.method === "client_credentials") {
      return this.#publishSetup(principal, (tx) =>
        this.#definitions.connectMachine(tx, principal, id),
      );
    }
    if (d.authentication.method !== "authorization_code")
      throw new ServiceError(
        409,
        "connect-not-supported",
        "Only authorization code connections use browser setup",
      );
    const expiresAt = new Date(this.#clock.now().getTime() + CONNECT_TRANSACTION_MS);
    const row = await this.#publishSetup(principal, async (tx) => {
      const live = await tx
        .selectFrom("definitions")
        .selectAll()
        .where("id", "=", id)
        .forShare()
        .executeTakeFirst();
      if (!live || !live.enabled || live.retired || live.generation !== d.generation)
        throw changed();
      if (mode === "personal" && !live.audience.includes(principal.trustedSiteId))
        throw checkoutError("not-in-audience");
      return tx
        .insertInto("connect_transactions")
        .values({
          definition_id: id,
          generation: d.generation,
          identity_id: principal.identityId,
          shared: mode === "shared",
          expires_at: expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    });
    return {
      kind: "redirect",
      transactionId: row.id,
      url: `${this.#origin}/connect/${row.id}`,
      expiresAt: expiresAt.toISOString(),
    };
  }
  async beginConnect(id: string, session: SignInSession): Promise<URL> {
    if (!uuid(id)) throw connectInvalid();
    const tx = await this.#db
      .selectFrom("connect_transactions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!tx || tx.status !== "pending" || tx.expires_at <= this.#clock.now())
      throw connectInvalid();
    if (tx.identity_id !== session.identityId) throw mismatch();
    await this.admission.require(session);
    if (tx.shared && !(await isOperator(this.#db, session.identity)))
      throw new ServiceError(
        403,
        "operator-required",
        "Connecting a shared definition needs an operator",
      );
    const d = await this.#live(tx.definition_id),
      auth = d.authentication;
    if (d.generation !== tx.generation || auth.method !== "authorization_code") throw changed();
    const state = randomToken(),
      verifier = randomToken();
    const url = new URL(auth.authorizationEndpoint);
    for (const [key, value] of Object.entries(auth.authorizeParameters ?? {}))
      url.searchParams.set(key, value);
    for (const [key, value] of Object.entries({
      response_type: "code",
      client_id: auth.clientAuthentication.clientId as string,
      redirect_uri: auth.ebayRuName ?? this.callbackUri,
      state,
      ...(auth.pkce === "S256"
        ? { code_challenge: pkceChallenge(verifier), code_challenge_method: "S256" }
        : {}),
      ...(d.scopes.length
        ? { [auth.scopeParameter.name]: d.scopes.join(auth.scopeParameter.separator) }
        : {}),
    }))
      url.searchParams.set(key, value);
    const claimed = await this.#db
      .updateTable("connect_transactions")
      .set({
        state_hash: hashToken(state),
        pkce_verifier: verifier,
        started: true,
        requested_scopes: JSON.stringify(
          url.searchParams
            .getAll(auth.scopeParameter.name)
            .flatMap((value) => value.split(auth.scopeParameter.separator).filter(Boolean)),
        ),
      })
      .where("id", "=", id)
      .where("status", "=", "pending")
      .where("started", "=", false)
      .where("expires_at", ">", this.#clock.now())
      .returning("id")
      .executeTakeFirst();
    if (!claimed) throw connectInvalid();
    return url;
  }
  async completeConnect(input: {
    query: URLSearchParams;
    session: SignInSession | undefined;
    signal?: AbortSignal;
  }): Promise<{ transactionId: string; definitionId: string }> {
    const state = input.query.get("state");
    if (!state) throw connectInvalid();
    const tx = await this.#db
      .updateTable("connect_transactions")
      .set({ state_hash: null })
      .where("state_hash", "=", hashToken(state))
      .returningAll()
      .executeTakeFirst();
    if (tx?.status === "failed" && tx.failure === "definition-changed") throw changed();
    if (
      !tx ||
      tx.status !== "pending" ||
      tx.expires_at <= this.#clock.now() ||
      !tx.pkce_verifier ||
      !tx.requested_scopes
    )
      throw connectInvalid();
    const requestedScopes = tx.requested_scopes;
    const pkceVerifier = tx.pkce_verifier;
    try {
      const session = input.session;
      if (!session || session.identityId !== tx.identity_id) throw mismatch();
      if (input.query.has("error"))
        throw new ServiceError(
          400,
          "authorization-denied",
          "The provider did not authorize the connection",
        );
      const code = input.query.get("code");
      if (!code)
        throw new ServiceError(
          400,
          "authorization-invalid",
          "The provider returned no authorization code",
        );
      const {
        definition: d,
        authentication: auth,
        secrets,
      } = await transaction(this.#db, async (t) => {
        const row = await t
          .selectFrom("definitions")
          .selectAll()
          .where("id", "=", tx.definition_id)
          .forShare()
          .executeTakeFirst();
        if (!row) throw checkoutError("definition-not-found");
        if (!row.enabled || row.retired) throw checkoutError("definition-disabled");
        const definition = definitionFromRow(row),
          authentication = definition.authentication;
        if (
          definition.generation !== tx.generation ||
          authentication.method !== "authorization_code"
        )
          throw changed();
        return {
          definition,
          authentication,
          secrets: {
            clientSecret: await readDefinitionSecret(
              t,
              this.#sealer,
              definition.id,
              "clientSecret",
            ),
            signingPrivateKey: await readDefinitionSecret(
              t,
              this.#sealer,
              definition.id,
              "signingPrivateKey",
            ),
          },
        };
      });
      await this.admission.require(session);
      const reading = await (async () => {
        try {
          const response = await tokenRequest(
            this.#outbound,
            d,
            secrets,
            {
              grant_type: "authorization_code",
              code,
              redirect_uri: auth.ebayRuName ?? this.callbackUri,
              ...(auth.pkce === "S256" ? { code_verifier: pkceVerifier } : {}),
            },
            false,
            this.#clock.now(),
            input.signal ?? AbortSignal.timeout(TOKEN_TIMEOUT_MS),
          ).catch((error: unknown) => {
            if (error instanceof ServiceError && error.upstream === "not-sent") throw error;
            throw new ServiceError(
              502,
              "exchange-uncertain",
              "The token request outcome is unknown",
              { upstream: "may-have-been-sent" },
            );
          });
          const reading = readTokens(auth.response, response, this.#clock.now());
          if (reading.kind === "error")
            throw new ServiceError(
              502,
              reading.definitive ? "exchange-failed" : "exchange-uncertain",
              reading.definitive
                ? "The provider refused the token request"
                : "The token request outcome is unknown",
            );
          return reading;
        } catch (error) {
          this.#failure(tx.definition_id, "exchange");
          throw error;
        }
      })();
      const connectionId = await this.#publishSetup(session, async (t) => {
        const row = await t
          .selectFrom("definitions")
          .selectAll()
          .where("id", "=", d.id)
          .forShare()
          .executeTakeFirst();
        if (
          !row ||
          row.retired ||
          !row.enabled ||
          row.generation !== d.generation ||
          row.secret_generation !== d.secretGeneration
        )
          throw changed();
        if (tx.shared && !(await isOperator(t, session.identity, { hold: true })))
          throw new ServiceError(403, "operator-required", "Operator access was removed");
        const pending = await t
          .selectFrom("connect_transactions")
          .select(["status", "expires_at"])
          .where("id", "=", tx.id)
          .forUpdate()
          .executeTakeFirst();
        if (!pending || pending.status !== "pending" || pending.expires_at <= this.#clock.now())
          throw connectInvalid();
        if (!tx.shared && !row.audience.includes(session.trustedSiteId))
          throw checkoutError("not-in-audience");
        const id = await replaceConnection(t, this.#sealer, {
          definition: d,
          ownerIdentityId: tx.shared ? null : tx.identity_id,
          credential: reading.credential,
          account: reading.account,
          scopes: reading.scopes ?? requestedScopes,
          now: this.#clock.now(),
        });
        await t
          .updateTable("connect_transactions")
          .set({ status: "connected", pkce_verifier: null })
          .where("id", "=", tx.id)
          .execute();
        if (tx.shared)
          await writeAudit(t, {
            actor: `operator:${identityKey(session.identity)}`,
            action: "connection.connect",
            target: d.id,
          });
        return id;
      });
      if (!reading.account) await this.#lookup(session, d, connectionId);
      return { transactionId: tx.id, definitionId: d.id };
    } catch (error) {
      await this.#db
        .updateTable("connect_transactions")
        .set({
          status: "failed",
          failure: error instanceof ServiceError ? error.code : "exchange-failed",
          pkce_verifier: null,
        })
        .where("id", "=", tx.id)
        .execute();
      throw error;
    }
  }
  async setPersonalCredential(
    principal: Principal,
    id: string,
    raw: unknown,
  ): Promise<AppDefinition> {
    const d = await this.#live(id);
    if (d.ownership !== "personal")
      throw new ServiceError(409, "shared-definition", "An operator sets shared credentials");
    if (!d.audience.includes(principal.trustedSiteId)) throw checkoutError("not-in-audience");
    const credential: StoredCredential = { input: normalizeCredential(d, raw, this.#clock.now()) };
    const committed = await this.#publishSetup(principal, async (tx) => {
      const live = await tx
        .selectFrom("definitions")
        .selectAll()
        .where("id", "=", id)
        .forShare()
        .executeTakeFirst();
      if (!live || !live.enabled || live.retired || live.generation !== d.generation)
        throw changed();
      if (!live.audience.includes(principal.trustedSiteId)) throw checkoutError("not-in-audience");
      const definition = definitionFromRow(live);
      const now = this.#clock.now();
      const connectionId = await replaceConnection(tx, this.#sealer, {
        definition,
        ownerIdentityId: principal.identityId,
        credential,
        account: null,
        scopes: definition.scopes,
        now,
      });
      const row = await tx
        .selectFrom("connections")
        .select([
          "status",
          "authorized_at",
          "credential_expires_at",
          "oauth_nonrenewable",
          "account",
          "account_name",
          "scopes",
        ])
        .where("id", "=", connectionId)
        .executeTakeFirstOrThrow();
      return { definition, connectionId, row };
    });
    const view = appDefinitionView(committed.definition, committed.row, this.#clock.now());
    const account = await this.#lookup(principal, committed.definition, committed.connectionId);
    if (account) view.account = account;
    return view;
  }
  /** Enrichment is optional after custody commits; it never changes the mutation's outcome. */
  async afterDefinitionMutation(
    principal: Principal,
    view: DefinitionView,
  ): Promise<DefinitionView> {
    if (
      !view.accountLookup ||
      view.ownership !== "shared" ||
      view.authentication.method !== "static" ||
      view.setup.state !== "ready" ||
      !view.credential.set
    )
      return view;
    await this.#lookup(principal, view);
    return view;
  }
  // Setup follows its exact connection; definition mutations remain bound to their view version.
  async #lookup(
    owner: CheckoutCaller,
    expected: {
      id: string;
      generation: number;
      secretGeneration?: number;
      version: number;
    },
    connectionId?: string,
  ): Promise<Account | undefined> {
    try {
      const snapshot = await transaction(this.#db, async (tx) => {
        const stored = await tx
          .selectFrom("definitions")
          .selectAll()
          .where("id", "=", expected.id)
          .forShare()
          .executeTakeFirst();
        if (
          !stored ||
          !stored.enabled ||
          stored.retired ||
          stored.generation !== expected.generation ||
          (expected.secretGeneration !== undefined &&
            stored.secret_generation !== expected.secretGeneration) ||
          (!connectionId && stored.version !== expected.version)
        )
          return undefined;
        const definition = definitionFromRow(stored);
        if (!definition.accountLookup) return undefined;
        let query = tx
          .selectFrom("connections")
          .selectAll()
          .where("definition_id", "=", definition.id)
          .where("generation", "=", definition.generation)
          .where("status", "=", "connected");
        query = connectionId
          ? query.where("id", "=", connectionId)
          : query.where("owner_identity_id", "is", null);
        const row = await query.forShare().executeTakeFirst();
        if (!row?.sealed || connectionNeedsAuthorization(definition, row, this.#clock.now()))
          return undefined;
        return {
          definition,
          accountLookup: definition.accountLookup,
          id: row.id,
          credentialGeneration: row.credential_generation,
          credential: openCredential(this.#sealer, row.id, row.sealed),
        };
      });
      if (!snapshot) return;
      const { definition: d, accountLookup, id, credential, credentialGeneration } = snapshot;
      await this.admission.require(owner);
      const body = await configuredRequest(
        this.#outbound,
        d,
        accountLookup,
        credential,
        AbortSignal.timeout(5000),
      );
      const account = firstText(body, accountLookup.id);
      if (!account) return;
      return await transaction(this.#db, async (tx) => {
        const live = await tx
          .selectFrom("definitions")
          .selectAll()
          .where("id", "=", d.id)
          .forShare()
          .executeTakeFirst();
        if (
          !live ||
          !live.enabled ||
          live.retired ||
          live.generation !== d.generation ||
          (!connectionId && live.version !== d.version) ||
          live.secret_generation !== d.secretGeneration
        )
          return;
        const updated = await tx
          .updateTable("connections")
          .set({ account, account_name: firstText(body, accountLookup.name) ?? null })
          .where("id", "=", id)
          .where("generation", "=", d.generation)
          .where("credential_generation", "=", credentialGeneration)
          .where("status", "=", "connected")
          .returning(["account", "account_name"])
          .executeTakeFirst();
        return updated?.account ? { id: updated.account, name: updated.account_name } : undefined;
      });
    } catch {
      try {
        this.#log.info("account lookup failed", {
          definitionId: expected.id,
          errorCode: "account-lookup-failed",
        });
      } catch {
        // Optional diagnostics cannot change the outcome of committed setup.
      }
    }
  }
  async webhookSnapshot(
    id: string,
  ): Promise<{ webhook: Webhook; signingSecret: string | undefined }> {
    return transaction(this.#db, async (tx) => {
      const row = await tx
        .selectFrom("definitions")
        .selectAll()
        .where("id", "=", id)
        .forShare()
        .executeTakeFirst();
      if (!row) throw notFound("definition-not-found", "No such definition");
      if (!row.enabled || row.retired)
        throw new ServiceError(403, "definition-disabled", "The definition is disabled");
      const definition = definitionFromRow(row);
      if (!definition.webhook)
        throw new ServiceError(
          409,
          "events-not-supported",
          "The definition has no webhook configuration",
        );
      return {
        webhook: definition.webhook,
        signingSecret: await readDefinitionSecret(tx, this.#sealer, id, "signingSecret"),
      };
    });
  }
  async disconnectOwn(principal: Principal, id: string): Promise<boolean> {
    const d = await this.#live(id);
    if (d.ownership !== "personal")
      throw new ServiceError(409, "shared-definition", "Operators disconnect shared connections");
    return this.#disconnect(
      { kind: "owner", definitionId: id, identityId: principal.identityId },
      "owner",
      actorOf(principal),
    );
  }
  async disconnectAny(principal: Principal, id: string): Promise<boolean> {
    if (!uuid(id)) throw notFound("connection-not-found", "No such connection");
    return this.#disconnect({ kind: "connection", id }, "operator", actorOf(principal));
  }
  async #disconnect(
    target:
      | { kind: "connection"; id: string }
      | { kind: "owner"; definitionId: string; identityId: string },
    reason: string,
    actor: string,
  ): Promise<boolean> {
    const preliminary =
      target.kind === "owner"
        ? { definition_id: target.definitionId }
        : await this.#db
            .selectFrom("connections")
            .select("definition_id")
            .where("id", "=", target.id)
            .executeTakeFirst();
    if (!preliminary) throw notFound("connection-not-found", "No such connection");
    const ended = await transaction(this.#db, async (tx) => {
      const definition = await tx
        .selectFrom("definitions")
        .selectAll()
        .where("id", "=", preliminary.definition_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      let connectionQuery = tx.selectFrom("connections").selectAll();
      connectionQuery =
        target.kind === "owner"
          ? connectionQuery
              .where("definition_id", "=", target.definitionId)
              .where("owner_identity_id", "=", target.identityId)
              .where("status", "<>", "disconnected")
          : connectionQuery.where("id", "=", target.id);
      const row = await connectionQuery.forUpdate().executeTakeFirst();
      let slot: ConnectionSlot;
      if (target.kind === "owner") slot = { kind: "owner", identityId: target.identityId };
      else {
        if (!row?.sealed || row.status === "disconnected") return undefined;
        slot =
          row.owner_identity_id === null
            ? { kind: "shared" }
            : { kind: "owner", identityId: row.owner_identity_id };
      }
      await invalidatePendingSetup(tx, definition.id, slot);
      if (!row?.sealed || row.status === "disconnected") return undefined;
      const d = definitionFromRow(definition);
      await tx
        .updateTable("connections")
        .set({
          status: "disconnected",
          sealed: null,
          disconnected_at: this.#clock.now(),
          disconnect_reason: reason,
          updated_at: this.#clock.now(),
        })
        .where("id", "=", row.id)
        .execute();
      await writeAudit(tx, { actor, action: "connection.disconnect", target: d.id });
      return { definition: d, id: row.id, sealed: row.sealed };
    });
    if (!ended) return false;
    if (ended.definition.revocation || ended.definition.authentication.method === "tableau_pat") {
      try {
        const credential = openCredential(this.#sealer, ended.id, ended.sealed);
        if (ended.definition.authentication.method === "tableau_pat") {
          if (credential.accessToken)
            await signOutTableau(
              this.#outbound,
              ended.definition,
              ended.definition.authentication,
              credential.accessToken,
            );
        } else if (ended.definition.revocation)
          await configuredRequest(
            this.#outbound,
            ended.definition,
            ended.definition.revocation,
            credential,
            AbortSignal.timeout(5000),
          );
      } catch {
        await writeAudit(this.#db, {
          actor,
          action: "connection.revoke-failed",
          target: ended.definition.id,
          detail: { code: "revoke-failed" },
        });
      }
    }
    return true;
  }
  async listConnections(
    filter: {
      definitionId?: string | undefined;
      status?: string | undefined;
      limit?: number | undefined;
      before?: string | undefined;
    } = {},
  ): Promise<ConnectionRecord[]> {
    if (
      filter.status !== undefined &&
      !["connected", "needs-authorization", "disconnected"].includes(filter.status)
    )
      throw invalid([{ path: "status", rule: "connection-status" }]);
    let query = this.#db
      .selectFrom("connections as c")
      .innerJoin("definitions as d", "d.id", "c.definition_id")
      .leftJoin("identities as i", "i.id", "c.owner_identity_id")
      .select([
        "c.id",
        "c.definition_id",
        "c.generation",
        "c.credential_generation",
        "c.credential_set_at",
        "c.owner_identity_id",
        "i.deployment_id as owner_deployment_id",
        "i.site_id as owner_site_id",
        "i.user_id as owner_user_id",
        "i.site_content_url as owner_site_content_url",
        "i.user_name as owner_user_name",
        "c.status",
        "c.account",
        "c.account_name",
        "c.scopes",
        "c.authorized_at",
        "c.credential_expires_at",
        "c.oauth_nonrenewable",
        "c.disconnected_at",
        "c.disconnect_reason",
        "d.configuration",
        sql<boolean>`c.sealed is not null`.as("credential_set"),
        sql<string>`c.created_at::text`.as("created_cursor"),
      ])
      .orderBy("c.created_at", "desc")
      .orderBy("c.id", "desc");
    if (filter.definitionId) query = query.where("c.definition_id", "=", filter.definitionId);
    const now = this.#clock.now();
    const limit = Math.min(filter.limit ?? 100, 1000);
    const rows: Awaited<ReturnType<typeof query.execute>> = [];
    // Bound each read and retain the shared authorization rule without retrieving credentials.
    let cursor: { created_cursor: string; id: string } | undefined;
    if (filter.before !== undefined) {
      if (!uuid(filter.before)) throw invalid([{ path: "before", rule: "connection-id" }]);
      cursor = await this.#db
        .selectFrom("connections")
        .select(["id", sql<string>`created_at::text`.as("created_cursor")])
        .where("id", "=", filter.before)
        .executeTakeFirst();
      if (!cursor) throw invalid([{ path: "before", rule: "retained-connection-id" }]);
    }
    while (rows.length < limit) {
      // Keep PostgreSQL's timestamp precision: converting through Date can repeat a boundary row.
      const page = cursor
        ? query.where(
            sql<boolean>`(c.created_at, c.id) < (${cursor.created_cursor}::timestamptz, ${cursor.id}::uuid)`,
          )
        : query;
      const batch = await page.limit(1000).execute();
      for (const row of batch) {
        const status = connectionNeedsAuthorization(row.configuration, row, now)
          ? ("needs-authorization" as const)
          : row.status;
        if (!filter.status || status === filter.status) rows.push({ ...row, status });
        if (rows.length === limit) break;
      }
      if (batch.length < 1000) break;
      cursor = batch[batch.length - 1]!;
    }
    return rows.map((r) => ({
      id: r.id,
      definitionId: r.definition_id,
      generation: r.generation,
      credentialGeneration: r.credential_generation,
      credential: {
        set: r.credential_set,
        setAt: r.credential_set ? r.credential_set_at.toISOString() : null,
      },
      owner: r.owner_identity_id,
      ownerIdentity: r.owner_identity_id
        ? {
            deploymentId: r.owner_deployment_id!,
            siteId: r.owner_site_id!,
            userId: r.owner_user_id!,
            siteContentUrl: r.owner_site_content_url!,
            userName: r.owner_user_name!,
          }
        : null,
      status: r.status,
      account: r.account ? { id: r.account, name: r.account_name } : null,
      scopes: r.scopes,
      authorizedAt: r.authorized_at.toISOString(),
      credentialExpiresAt: r.credential_expires_at?.toISOString() ?? null,
      disconnectedAt: r.disconnected_at?.toISOString() ?? null,
      disconnectReason: r.disconnect_reason,
    }));
  }
}
