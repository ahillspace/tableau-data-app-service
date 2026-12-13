import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { after, before, beforeEach, describe, type TestContext, test } from "node:test";
import { type KyselyPlugin, sql } from "kysely";
import pg from "pg";
import type { CredentialLease, OutgoingRequest } from "../src/connections/types.ts";
import {
  addOperator,
  addSite,
  listOperators,
  listSites,
  removeOperator,
  removeSite,
  setSiteEnabled,
} from "../src/identity/directory.ts";
import type { Principal, SignInSession } from "../src/identity/types.ts";
import { Operations } from "../src/operations/status.ts";
import type { Db } from "../src/persistence/database.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import { NativeRouter } from "../src/router/router.ts";
import {
  type ConnectionsHarness,
  connectionsHarness,
  groupAdmission,
} from "./support/connections.ts";
import { freshDatabase, testKeys } from "./support/db.ts";
import { oauthAuthentication, standardTokenResponse } from "./support/definitions.ts";
import {
  appSignIn,
  DEPLOYMENT,
  type IdentityHarness,
  identityHarness,
  operatorSignIn,
  tableauSignIn,
} from "./support/identity.ts";
import { OAuthStandIn } from "./support/oauth.ts";
import { TableauStandIn, type TableauUser } from "./support/tableau.ts";

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ServiceError, String(error));
    return error.code;
  }
  assert.fail("expected a ServiceError");
}

function fieldRules(error: unknown): Record<string, string> {
  assert.ok(error instanceof ServiceError, String(error));
  return Object.fromEntries((error.fields ?? []).map((f) => [f.path, f.rule]));
}

function applied(
  lease: { apply(r: OutgoingRequest): void },
  target = "/v1/thing",
): OutgoingRequest {
  const request: OutgoingRequest = { target, headers: [] };
  lease.apply(request);
  return request;
}

const alice: TableauUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-a",
  userName: "alice@example.com",
};
const bob: TableauUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-b",
  userName: "bob@example.com",
};
const operatorUser: TableauUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-op",
  userName: "op@example.com",
};

type Person = { principal: Principal; session: SignInSession; cookie: string };

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("connections", () => {
  let tableau: TableauStandIn;
  let provider: OAuthStandIn;
  let db: Db;
  let closeDb: (() => Promise<void>) | undefined;
  let h: IdentityHarness;
  let c: ConnectionsHarness;
  let siteId: string;
  const keys = testKeys();

  async function person(user: TableauUser, operator = false): Promise<Person> {
    const { cookie } = await tableauSignIn(h, tableau, user);
    const session = (await h.identity.readSignInSession(cookie)) as SignInSession;
    const { principal } = operator ? await operatorSignIn(h, cookie) : await appSignIn(h, cookie);
    return { principal, session, cookie };
  }

  async function restrict(owner: Principal) {
    const group = await groupAdmission(db, h.clock, owner);
    const replica = connectionsHarness(db, {
      keys,
      clock: h.clock,
      outbound: h.outbound,
      admission: group.admission,
    });
    return { group, replica };
  }

  function revokeOnResponse(t: TestContext, group: Awaited<ReturnType<typeof groupAdmission>>) {
    const send = h.outbound.request.bind(h.outbound);
    t.mock.method(
      h.outbound,
      "request",
      async (...args: Parameters<typeof send>) => {
        const response = await send(...args);
        await group.expire("deny");
        return response;
      },
      { times: 1 },
    );
  }

  function oauthDefinition(overrides: Record<string, unknown> = {}) {
    return {
      id: "crm",
      displayName: "CRM",
      authentication: oauthAuthentication(provider),
      ownership: "personal",
      apiHosts: [`${provider.origin}/api`],
      scopes: ["read"],
      audience: [siteId],
      privateHosts: true,
      ...overrides,
    };
  }

  async function setClientSecret(operator: Person, defId: string) {
    const view = await c.definitions.viewForOperators(defId);
    await c.definitions.setSecrets("test", defId, {
      expectedVersion: view.version,
      secrets: { clientSecret: provider.clientSecret },
    });
  }

  /** Runs the whole OAuth connect for a person and returns the transaction ID. */
  async function connect(
    who: Person,
    defId: string,
    mode: "personal" | "shared" = "personal",
    service = c,
  ) {
    const started = await service.connections.startConnect(who.principal, defId, mode);
    assert.equal(started.kind, "redirect");
    const url = await service.connections.beginConnect(started.transactionId, who.session);
    const query = provider.authorize(url);
    await service.connections.completeConnect({ query, session: who.session });
    return started.transactionId;
  }

  before(async () => {
    tableau = await new TableauStandIn().start();
    provider = await new OAuthStandIn().start();
  });
  after(async () => {
    await h.close();
    await closeDb?.();
    await provider.close();
    await tableau.close();
  });
  beforeEach(async () => {
    provider.reset();
    if (closeDb) {
      await h.close();
      await closeDb();
    }
    ({ db, close: closeDb } = await freshDatabase());
    h = await identityHarness(db, tableau);
    c = connectionsHarness(db, {
      keys,
      outbound: h.outbound,
      clock: h.clock,
    });
    // The trusted site binds to its Tableau site ID at the first sign-in.
    await tableauSignIn(h, tableau, operatorUser);
    siteId = ((await listSites(db))[0] as { id: string }).id;
  });

  test("queued editor mutations return their own committed versions and projections", async () => {
    const initial = await c.definitions.create("test", oauthDefinition());
    let first!: Promise<Awaited<ReturnType<typeof c.definitions.patch>>>;
    let second!: Promise<Awaited<ReturnType<typeof c.definitions.patch>>>;
    const waiters = async (count: number) => {
      for (let i = 0; ; i++) {
        const result = await sql<{
          n: string;
        }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
          db,
        );
        if (Number(result.rows[0]?.n) >= count) return;
        assert.ok(i < 100, "queued editors reached transaction lock");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    await db.transaction().execute(async (holder) => {
      await sql`select pg_advisory_xact_lock(7342002)`.execute(holder);
      first = c.definitions.patch("first", "crm", {
        expectedVersion: initial.version,
        displayName: "First editor",
      });
      await waiters(1);
      second = c.definitions.patch("second", "crm", {
        expectedVersion: initial.version + 1,
        displayName: "Second editor",
      });
      await waiters(2);
    });
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.version, initial.version + 1);
    assert.equal(one.displayName, "First editor");
    assert.equal(two.version, initial.version + 2);
    assert.equal(two.displayName, "Second editor");
    assert.equal((await c.definitions.viewForOperators("crm")).version, two.version);
  });

  async function waitForLocks(count: number) {
    await until(async () => {
      const waiting = await sql`select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`.execute(db);
      return waiting.rows.length === count;
    }, `${count} waiting transactions`);
  }

  for (const operation of ["checkout", "setup", "denied setup"]) {
    test(`group expiry during concurrent ${operation} preserves shared decisions`, async () => {
      const a = await person(alice);
      const setup = operation !== "checkout";
      await c.definitions.create(
        "test",
        oauthDefinition(setup ? { authentication: { method: "static" } } : {}),
      );
      if (!setup) {
        await setClientSecret(a, "crm");
        provider.expiresIn = 30;
        await connect(a, "crm");
        provider.tokenRequests = [];
        h.clock.offsetMs += 31000;
        provider.expiresIn = 3600;
      }
      const { group, replica } = await restrict(a.principal);
      await group.admission.require(a.principal);
      const start = () =>
        setup
          ? replica.connections.setPersonalCredential(a.principal, "crm", {
              kind: "token",
              value: "inert-key",
            })
          : replica.connections.checkout(a.principal, "crm");
      const deny = operation === "denied setup";
      const pending: Promise<unknown>[] = [];
      await db.transaction().execute(async (holder) => {
        if (setup)
          await sql`select pg_advisory_xact_lock(hashtextextended(${"connection:crm:" + a.principal.identityId},0))`.execute(
            holder,
          );
        else
          await holder
            .selectFrom("connections")
            .select("id")
            .where("definition_id", "=", "crm")
            .forUpdate()
            .execute();
        pending.push(deny ? assert.rejects(start(), { code: "admission-denied" }) : start());
        await waitForLocks(1);
        await group.expire(deny ? "deny" : "allow");
        if (!deny) {
          pending.push(start());
          await waitForLocks(2);
        }
      });
      await Promise.all(pending);
      assert.equal(provider.tokenRequests.length, setup ? 0 : 1);
      if (deny) {
        assert.deepEqual(await db.selectFrom("connections").select("id").execute(), []);
        assert.deepEqual(
          await db
            .selectFrom("admission_decisions")
            .select("allowed")
            .where("expires_at", ">", sql<Date>`clock_timestamp()`)
            .execute(),
          [{ allowed: false }],
        );
      }
    });
  }

  test("shared machine Connect cannot renew authorization after admission expires", async () => {
    const { principal } = await person(operatorUser, true);
    await c.definitions.create(
      "test",
      oauthDefinition({
        ownership: "shared",
        credential: null,
        authentication: {
          method: "client_credentials",
          tokenEndpoint: provider.origin + "/token",
          clientAuthentication: { method: "none", clientId: provider.clientId },
          scopeParameter: { name: "scope", separator: " " },
          response: standardTokenResponse,
        },
      }),
    );
    const { group, replica } = await restrict(principal);
    let denied!: Promise<void>;
    await db.transaction().execute(async (tx) => {
      await tx
        .selectFrom("definitions")
        .select("id")
        .where("id", "=", "crm")
        .forUpdate()
        .executeTakeFirstOrThrow();
      denied = assert.rejects(replica.connections.startConnect(principal, "crm", "shared"), {
        code: "admission-denied",
      });
      await waitForLocks(1);
      await group.expire("deny");
      await assert.rejects(group.admission.require(principal), { code: "admission-denied" });
    });
    await denied;
    assert.deepEqual(await db.selectFrom("connections").select("id").execute(), []);
    assert.equal(provider.tokenRequests.length, 0);
  });

  test("short-lived OAuth tokens are reused until their proportional refresh lead time", async () => {
    provider.expiresIn = 30;
    await c.definitions.create("test", oauthDefinition());
    const a = await person(alice);
    await setClientSecret(a, "crm");
    await connect(a, "crm");
    provider.tokenRequests = [];
    await c.connections.checkout(a.principal, "crm");
    await c.connections.checkout(a.principal, "crm");
    assert.equal(provider.tokenRequests.length, 0);
    h.clock.offsetMs += 28_000;
    await c.connections.checkout(a.principal, "crm");
    assert.equal(provider.tokenRequests.length, 1);
    assert.equal(provider.tokenRequests[0]?.grantType, "refresh_token");
    await c.connections.checkout(a.principal, "crm");
    assert.equal(provider.tokenRequests.length, 1);
  });

  test("an admission outage blocks token refresh and loss of access during rotation withholds the new lease", async (t) => {
    provider.expiresIn = 30;
    await c.definitions.create("test", oauthDefinition());
    const a = await person(alice);
    await setClientSecret(a, "crm");
    await connect(a, "crm");
    provider.tokenRequests = [];
    const { group, replica } = await restrict(a.principal);
    const checkout = () => replica.connections.checkout(a.principal, "crm");
    await group.expire("offline");
    assert.equal(await code(checkout()), "admission-unavailable");
    assert.equal(provider.tokenRequests.length, 0);

    await group.expire("allow");
    await group.admission.require(a.principal);
    revokeOnResponse(t, group);
    assert.equal(await code(checkout()), "admission-denied");
    assert.equal(provider.tokenRequests.length, 1);
    assert.equal(await code(checkout()), "admission-denied");
    assert.equal(provider.tokenRequests.length, 1);
    // This provider rotates one-use refresh tokens. Losing the new one would break re-entry.
    await group.expire("allow");
    await checkout();
    assert.deepEqual(
      provider.tokenRequests.map((r) => r.grantType),
      ["refresh_token", "refresh_token"],
    );
  });

  test("a signed upload that outlasts its group decision is checked before dispatch", async (t) => {
    await c.definitions.create("test", {
      id: "cost",
      displayName: "Cost",
      ownership: "shared",
      audience: [siteId],
      authentication: { method: "static" },
      apiHosts: ["https://ce.us-east-1.amazonaws.com"],
      credentialPlacement: { kind: "aws-sigv4", service: "ce", region: "us-east-1" },
      credential: {
        kind: "aws",
        accessKeyId: "TESTCREDENTIAL000001",
        secretAccessKey: "OnlyForSyntheticTests00000000000000000000",
      },
    });
    const { principal } = await person(alice);
    const { group, replica } = await restrict(principal);
    const router = new NativeRouter({
      connections: replica.connections,
      outbound: h.outbound,
      log: new Log(() => {}),
    });
    const upstream = t.mock.method(h.outbound, "request", async () => {
      throw new Error("must not send");
    });
    const upload = Readable.from(
      (async function* () {
        await group.expire("deny");
        yield Buffer.from("{}");
      })(),
    );
    const result = router.forward({
      principal,
      definitionId: "cost",
      method: "POST",
      target: "/",
      headers: [
        ["content-type", "application/x-amz-json-1.1"],
        ["x-amz-target", "AWSInsightsIndexService.GetCostAndUsage"],
      ],
      body: upload,
      signal: new AbortController().signal,
    });
    assert.equal(await code(result), "admission-denied");
    assert.equal(upstream.mock.callCount(), 0);
  });

  test("an operator's committed credential survives a blocked account lookup", async (t) => {
    const { principal } = await person(operatorUser, true);
    const view = await c.definitions.create("test", {
      id: "lookup",
      displayName: "Lookup",
      ownership: "shared",
      audience: [siteId],
      authentication: { method: "static" },
      credential: { kind: "token", value: "synthetic-operator-key" },
      apiHosts: [provider.origin],
      privateHosts: true,
      accountLookup: {
        url: `${provider.origin}/account`,
        method: "GET",
        credential: "accessToken",
        encoding: "query",
        response: { successStatuses: [200] },
        id: [["id"]],
      },
    });
    const { group, replica } = await restrict(principal);
    const upstream = t.mock.method(h.outbound, "request", async () => ({
      status: 200,
      headers: [],
      body: Readable.from(['{"id":"active"}']),
    }));
    await group.expire("deny");
    assert.equal(await replica.connections.afterDefinitionMutation(principal, view), view);
    assert.equal(upstream.mock.callCount(), 0);
    await group.expire("allow");
    await replica.connections.afterDefinitionMutation(principal, view);
    assert.equal(upstream.mock.callCount(), 1);
  });

  test("OAuth scope snapshots follow the finalized URL and configured scope parameter", async () => {
    const cases = [
      {
        id: "literal-scopes",
        name: "scope",
        separator: " " as const,
        endpoint: "",
        parameters: { scope: "literal-read literal-write" },
        expected: ["literal-read", "literal-write"],
      },
      {
        id: "url-scopes",
        name: "scope",
        separator: " " as const,
        endpoint: "?scope=url-read%20url-write",
        parameters: {},
        expected: ["url-read", "url-write"],
      },
      {
        id: "custom-scopes",
        name: "permissions",
        separator: "," as const,
        endpoint: "?permissions=custom-read%2Ccustom-write",
        parameters: {},
        expected: ["custom-read", "custom-write"],
      },
    ];
    const a = await person(alice);
    for (const fixture of cases) {
      const authentication = oauthAuthentication(provider);
      delete authentication.response.mapping.scope;
      authentication.authorizationEndpoint += fixture.endpoint;
      authentication.scopeParameter = { name: fixture.name, separator: fixture.separator };
      authentication.authorizeParameters = fixture.parameters;
      await c.definitions.create(
        "test",
        oauthDefinition({ id: fixture.id, authentication, scopes: [] }),
      );
      await setClientSecret(a, fixture.id);
      const started = await c.connections.startConnect(a.principal, fixture.id, "personal");
      const authorization = await c.connections.beginConnect(started.transactionId, a.session);
      assert.deepEqual(
        authorization.searchParams.get(fixture.name)?.split(fixture.separator),
        fixture.expected,
      );
      const transaction = await db
        .selectFrom("connect_transactions")
        .select("requested_scopes")
        .where("id", "=", started.transactionId)
        .executeTakeFirstOrThrow();
      assert.deepEqual(transaction.requested_scopes, fixture.expected);
      await c.connections.completeConnect({
        query: provider.authorize(authorization),
        session: a.session,
      });
      const connection = await db
        .selectFrom("connections")
        .select("scopes")
        .where("definition_id", "=", fixture.id)
        .executeTakeFirstOrThrow();
      assert.deepEqual(connection.scopes, fixture.expected);
    }
  });

  test("OAuth grant scope metadata falls back to the original authorization request", async () => {
    const authentication = oauthAuthentication(provider);
    delete authentication.response.mapping.scope;
    await c.definitions.create("test", oauthDefinition({ authentication }));
    const a = await person(alice);
    await setClientSecret(a, "crm");
    const started = await c.connections.startConnect(a.principal, "crm", "personal");
    const authorization = await c.connections.beginConnect(started.transactionId, a.session);
    assert.equal(authorization.searchParams.get("scope"), "read");
    await c.definitions.patch("test", "crm", {
      expectedVersion: (await c.definitions.viewForOperators("crm")).version,
      scopes: ["write"],
    });
    await c.connections.completeConnect({
      query: provider.authorize(authorization),
      session: a.session,
    });
    const row = await db
      .selectFrom("connections")
      .select("scopes")
      .where("definition_id", "=", "crm")
      .executeTakeFirstOrThrow();
    assert.deepEqual(row.scopes, ["read"]);
  });

  test("queued definition creation validates audience once after authoritative site removal", async () => {
    const extra = await addSite(db, "test", { deploymentId: DEPLOYMENT, contentUrl: "temporary" });
    let audienceReads = 0;
    const observer: KyselyPlugin = {
      transformQuery(args) {
        if (
          args.node.kind === "SelectQueryNode" &&
          JSON.stringify(args.node.from).includes('"name":"trusted_sites"')
        )
          audienceReads++;
        return args.node;
      },
      async transformResult(args) {
        return args.result;
      },
    };
    const observed = connectionsHarness(db.withPlugin(observer), {
      keys,
      outbound: h.outbound,
      clock: h.clock,
    });
    const waiters = async (count: number) => {
      for (let i = 0; ; i++) {
        const waiting = await sql<{
          n: string;
        }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
          db,
        );
        if (Number(waiting.rows[0]?.n) >= count) return;
        assert.ok(i < 100, "operator writes reached shared audience lock");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    let removing!: Promise<void>;
    let creating!: Promise<string>;
    await db.transaction().execute(async (holder) => {
      await sql`select pg_advisory_xact_lock(7342002)`.execute(holder);
      removing = removeSite(db, "test", extra.id);
      await waiters(1);
      creating = code(
        observed.definitions.create(
          "test",
          oauthDefinition({ id: "concurrent-audience", audience: [extra.id] }),
        ),
      );
      await waiters(2);
      assert.equal(audienceReads, 0);
    });
    await removing;
    assert.equal(await creating, "invalid-request");
    assert.equal(audienceReads, 1);
    assert.equal(
      (
        await db
          .selectFrom("definitions")
          .select("id")
          .where("id", "=", "concurrent-audience")
          .execute()
      ).length,
      0,
    );
  });

  test("repeating an operator disconnect of historical authority preserves a fresh owner setup", async () => {
    await c.definitions.create("test", oauthDefinition());
    const a = await person(alice);
    const op = await person(operatorUser, true);
    await setClientSecret(op, "crm");
    await connect(a, "crm");
    const historical = (await c.connections.listConnections({ definitionId: "crm" }))[0]!;
    await c.connections.disconnectOwn(a.principal, "crm");
    const fresh = await c.connections.startConnect(a.principal, "crm", "personal");
    assert.equal(await c.connections.disconnectAny(op.principal, historical.id), false);
    assert.equal(
      (
        await db
          .selectFrom("connect_transactions")
          .select("status")
          .where("id", "=", fresh.transactionId)
          .executeTakeFirstOrThrow()
      ).status,
      "pending",
    );
    assert.equal(await c.connections.disconnectOwn(a.principal, "crm"), false);
    assert.equal(
      (
        await db
          .selectFrom("connect_transactions")
          .select("status")
          .where("id", "=", fresh.transactionId)
          .executeTakeFirstOrThrow()
      ).status,
      "failed",
    );
  });

  test("shared credential clear retires pending shared setup under the definition write", async () => {
    await c.definitions.create("test", oauthDefinition({ ownership: "shared" }));
    const op = await person(operatorUser, true);
    await setClientSecret(op, "crm");
    await connect(op, "crm", "shared");
    const pending = await c.connections.startConnect(op.principal, "crm", "shared");
    assert.equal(pending.kind, "redirect");
    if (pending.kind !== "redirect") assert.fail("OAuth setup expected");
    await c.definitions.setSecrets("test", "crm", {
      expectedVersion: (await c.definitions.viewForOperators("crm")).version,
      credential: null,
    });
    const row = await db
      .selectFrom("connect_transactions")
      .select(["status", "state_hash", "pkce_verifier"])
      .where("id", "=", pending.transactionId)
      .executeTakeFirstOrThrow();
    assert.deepEqual(row, { status: "failed", state_hash: null, pkce_verifier: null });
  });

  test("queued personal setup and publication use the audience committed by a concurrent definition edit", async () => {
    const a = await person(alice);
    for (const operation of ["start", "manual", "oauth"] as const) {
      const id = `audience-race-${operation}`;
      await c.definitions.create(
        "test",
        oauthDefinition({
          id,
          ...(operation === "manual" ? { authentication: { method: "static" } } : {}),
        }),
      );
      let query: URLSearchParams | undefined;
      if (operation === "oauth") {
        await setClientSecret(a, id);
        const started = await c.connections.startConnect(a.principal, id, "personal");
        query = provider.authorize(
          await c.connections.beginConnect(started.transactionId, a.session),
        );
      }
      let outcome!: Promise<string>;
      await db.transaction().execute(async (holder) => {
        await holder
          .selectFrom("definitions")
          .select("id")
          .where("id", "=", id)
          .forUpdate()
          .execute();
        outcome = code(
          operation === "start"
            ? c.connections.startConnect(a.principal, id, "personal")
            : operation === "manual"
              ? c.connections.setPersonalCredential(a.principal, id, {
                  kind: "token",
                  value: "inert-key",
                })
              : c.connections.completeConnect({ query: query!, session: a.session }),
        );
        await until(
          async () =>
            Number(
              (
                await sql<{
                  n: string;
                }>`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
                  db,
                )
              ).rows[0]?.n,
            ) > 0,
          "setup/publication to wait for the definition edit",
        );
        await holder
          .updateTable("definitions")
          .set({ audience: "[]" })
          .where("id", "=", id)
          .execute();
      });
      assert.equal(await outcome, "not-in-audience");
      assert.equal(
        (await db.selectFrom("connections").select("id").where("definition_id", "=", id).execute())
          .length,
        0,
      );
      assert.equal(
        (
          await db
            .selectFrom("connect_transactions")
            .select("id")
            .where("definition_id", "=", id)
            .where("status", "=", "pending")
            .execute()
        ).length,
        0,
      );
    }
  });

  test("isolated personal publication rechecks locked definition snapshots before any credential writer", async () => {
    for (const oauth of [false, true]) {
      const id = oauth ? "oauth-publication" : "static-publication";
      await c.definitions.create(
        "test",
        oauthDefinition({ id, ...(oauth ? {} : { authentication: { method: "static" } }) }),
      );
      const a = await person(alice);
      if (oauth) await setClientSecret(a, id);
      let locked = 0;
      let writerCalls = 0;
      const replaced = new Set<object>();
      const plugin: KyselyPlugin = {
        transformQuery(args) {
          if (
            args.node.kind === "SelectQueryNode" &&
            JSON.stringify(args.node.from).includes('"name":"definitions"') &&
            args.node.endModifiers?.some((modifier) => modifier.modifier === "ForShare")
          ) {
            locked++;
            if (locked === (oauth ? 2 : 1)) replaced.add(args.queryId);
          }
          if (
            args.node.kind === "InsertQueryNode" &&
            args.node.into?.table.identifier.name === "connections"
          ) {
            writerCalls++;
            throw new Error("isolated credential writer must not be reached");
          }
          return args.node;
        },
        async transformResult(args) {
          return replaced.has(args.queryId)
            ? { ...args.result, rows: args.result.rows.map((row) => ({ ...row, audience: [] })) }
            : args.result;
        },
      };
      const isolated = connectionsHarness(db.withPlugin(plugin), {
        keys,
        outbound: h.outbound,
        clock: h.clock,
      });
      let publication: Promise<unknown>;
      if (oauth) {
        const started = await c.connections.startConnect(a.principal, id, "personal");
        const authorization = await c.connections.beginConnect(started.transactionId, a.session);
        publication = isolated.connections.completeConnect({
          query: provider.authorize(authorization),
          session: a.session,
        });
      } else
        publication = isolated.connections.setPersonalCredential(a.principal, id, {
          kind: "token",
          value: "inert-fixture-key",
        });
      assert.equal(await code(publication), "not-in-audience");
      assert.equal(writerCalls, 0);
      assert.equal(
        (await db.selectFrom("connections").select("id").where("definition_id", "=", id).execute())
          .length,
        0,
      );
    }
  });

  test("concurrent browser begins claim one pending setup and preserve its provider state", async () => {
    await c.definitions.create("test", oauthDefinition());
    const a = await person(alice);
    await setClientSecret(a, "crm");
    const started = await c.connections.startConnect(a.principal, "crm", "personal");
    const results = await Promise.allSettled([
      c.connections.beginConnect(started.transactionId, a.session),
      c.connections.beginConnect(started.transactionId, a.session),
    ]);
    const winners = results.filter((result) => result.status === "fulfilled");
    assert.equal(winners.length, 1);
    const winner = winners[0]!;
    assert.ok(winner.status === "fulfilled");
    const loser = results.find((result) => result.status === "rejected");
    assert.ok(loser?.status === "rejected" && loser.reason instanceof ServiceError);
    assert.equal(loser.reason.code, "connect-transaction-invalid");
    await c.connections.completeConnect({
      query: provider.authorize(winner.value),
      session: a.session,
    });
    assert.ok(await c.connections.checkout(a.principal, "crm"));
  });

  test("a browser begin that loses to owner disconnect returns no provider redirect", async () => {
    await c.definitions.create("test", oauthDefinition());
    const a = await person(alice);
    const started = await c.connections.startConnect(a.principal, "crm", "personal");
    const selected = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const reads = new Set<object>();
    const paused = connectionsHarness(
      db.withPlugin({
        transformQuery(args) {
          if (
            args.node.kind === "SelectQueryNode" &&
            JSON.stringify(args.node.from).includes('"name":"connect_transactions"')
          )
            reads.add(args.queryId);
          return args.node;
        },
        async transformResult(args) {
          if (reads.delete(args.queryId)) {
            selected.resolve();
            await resume.promise;
          }
          return args.result;
        },
      }),
      { keys, outbound: h.outbound, clock: h.clock },
    );
    const beginning = code(paused.connections.beginConnect(started.transactionId, a.session));
    try {
      await selected.promise;
      assert.equal(await c.connections.disconnectOwn(a.principal, "crm"), false);
    } finally {
      resume.resolve();
    }
    assert.equal(await beginning, "connect-transaction-invalid");
  });

  test("OAuth publication cannot restore a slot disconnected during token exchange", async () => {
    for (const shared of [false, true]) {
      const id = shared ? "shared-exchange" : "owner-exchange";
      const a = await person(shared ? operatorUser : alice, shared);
      await c.definitions.create(
        "test",
        oauthDefinition({ id, ownership: shared ? "shared" : "personal" }),
      );
      await setClientSecret(a, id);
      await connect(a, id, shared ? "shared" : "personal");
      const current = (await c.connections.listConnections({ definitionId: id }))[0]!;
      const started = await c.connections.startConnect(
        a.principal,
        id,
        shared ? "shared" : "personal",
      );
      assert.equal(started.kind, "redirect");
      if (started.kind !== "redirect") assert.fail("OAuth setup expected");
      const authorization = await c.connections.beginConnect(started.transactionId, a.session);
      const requestCount = provider.tokenRequests.length;
      provider.faults = { delayMs: 200 };
      const publication = code(
        c.connections.completeConnect({
          query: provider.authorize(authorization),
          session: a.session,
        }),
      );
      await until(
        () => provider.tokenRequests.length > requestCount,
        "the token exchange to start",
      );
      assert.equal(
        shared
          ? await c.connections.disconnectAny(a.principal, current.id)
          : await c.connections.disconnectOwn(a.principal, id),
        true,
      );
      assert.equal(await publication, "connect-transaction-invalid");
      provider.faults = {};
      assert.equal(
        (await c.connections.listConnections({ definitionId: id })).every(
          (row) => row.status === "disconnected",
        ),
        true,
      );
      await connect(a, id, shared ? "shared" : "personal");
      assert.ok(await c.connections.checkout(a.principal, id));
    }
  });

  test("owner disconnect atomically ends only that owner's pending setups and permits fresh consent", async () => {
    await c.definitions.create("test", oauthDefinition());
    const a = await person(alice);
    const b = await person(bob);
    await setClientSecret(a, "crm");
    await connect(a, "crm");
    const own = await c.connections.startConnect(a.principal, "crm", "personal");
    const other = await c.connections.startConnect(b.principal, "crm", "personal");
    await c.connections.beginConnect(own.transactionId, a.session);
    assert.equal(await c.connections.disconnectOwn(a.principal, "crm"), true);
    const pending = await db
      .selectFrom("connect_transactions")
      .select(["id", "status", "state_hash", "pkce_verifier"])
      .where("id", "in", [own.transactionId, other.transactionId])
      .execute();
    const ended = pending.find((row) => row.id === own.transactionId);
    assert.deepEqual(ended, {
      id: own.transactionId,
      status: "failed",
      state_hash: null,
      pkce_verifier: null,
    });
    assert.equal(pending.find((row) => row.id === other.transactionId)?.status, "pending");
    await connect(a, "crm");
    assert.ok(await c.connections.checkout(a.principal, "crm"));
  });

  test("authorized personal credential commits use the current audience and trusted-site owner", async () => {
    const a = await person(alice);
    await c.definitions.create("test", {
      id: "static-current",
      displayName: "Current",
      authentication: { method: "static" },
      ownership: "personal",
      apiHosts: ["https://work.example"],
      audience: [siteId],
    });
    await c.connections.setPersonalCredential(a.principal, "static-current", {
      kind: "token",
      value: "current-owner-key",
    });
    const row = await db
      .selectFrom("connections")
      .select(["owner_identity_id", "status"])
      .where("definition_id", "=", "static-current")
      .executeTakeFirstOrThrow();
    assert.deepEqual(row, { owner_identity_id: a.principal.identityId, status: "connected" });
    assert.ok(await c.connections.checkout(a.principal, "static-current"));
  });

  test("V10 a definition is validated as a whole and every failing field is reported", async () => {
    const op = await person(operatorUser, true);
    const error = await c.definitions
      .create("test", {
        id: "Bad Id",
        displayName: "",
        ownership: "team",
        apiHosts: ["http://plain.example", "https://ok.example/api"],
        authentication: { ...oauthAuthentication(provider), tokenEndpoint: "not a url" },
        credentialPlacement: { kind: "header", name: "Host" },
        audience: [siteId],
        reauthorizationInterval: 5,
        secrets: { clientSecret: "never-accepted" },
        mystery: 1,
      })
      .catch((e) => e);
    const rules = fieldRules(error);
    for (const path of [
      "id",
      "displayName",
      "ownership",
      "apiHosts.0",
      "credentialPlacement.name",
      "reauthorizationInterval",
    ])
      assert.ok(rules[path], `missing error for ${path}`);
    assert.equal(rules["authentication.tokenEndpoint"], "https-url");
    assert.equal(rules[""], "unknown-field:mystery");
    assert.ok(!JSON.stringify(error.toBody()).includes("never-accepted"));

    const unknownAudience = oauthDefinition({ audience: ["00000000-0000-0000-0000-000000000000"] });
    await assert.rejects(c.definitions.create("test", unknownAudience), (error) => {
      assert.deepEqual(fieldRules(error), { "audience.0": "trusted-site" });
      return true;
    });
    assert.equal(await db.selectFrom("definitions").select("id").executeTakeFirst(), undefined);

    const view = await c.definitions.create("test", oauthDefinition());
    assert.equal(view.generation, 1);
    assert.equal(
      view.authentication.method === "authorization_code" &&
        view.authentication.clientAuthentication.method,
      "client_secret_basic",
    );
    assert.equal(view.secrets.clientSecret.set, false);
    assert.equal(await code(c.definitions.create("test", oauthDefinition())), "definition-exists");
    await setClientSecret(op, "crm");
    const after = await c.definitions.viewForOperators("crm");
    assert.equal(after.secrets.clientSecret.set, true);
    assert.ok(!JSON.stringify(after).includes(provider.clientSecret));
    // A patch only takes in-place fields.
    assert.deepEqual(
      fieldRules(
        await c.definitions
          .patch("test", "crm", {
            expectedVersion: after.version,
            apiHosts: ["https://elsewhere.example"],
          })
          .catch((e) => e),
      ),
      {
        apiHosts: "requires-redefine",
      },
    );
  });

  test("V11 in-place changes keep connections; redefinition and retirement end them; IDs survive", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    await c.definitions.create("test", oauthDefinition());
    await setClientSecret(op, "crm");
    await connect(a, "crm");
    assert.equal(
      applied(await c.connections.checkout(a.principal, "crm")).headers[0]?.[1],
      "Bearer a-1",
    );

    await c.definitions.patch("test", "crm", {
      expectedVersion: (await c.definitions.viewForOperators("crm")).version,
      displayName: "CRM renamed",
      scopes: ["read", "write"],
    });
    assert.equal(
      applied(await c.connections.checkout(a.principal, "crm", undefined)).headers[0]?.[1],
      "Bearer a-1",
    );

    // Disabling stops checkouts without ending the connection; enabling restores them.
    await c.definitions.patch("test", "crm", {
      expectedVersion: (await c.definitions.viewForOperators("crm")).version,
      enabled: false,
    });
    assert.equal(await code(c.connections.checkout(a.principal, "crm")), "definition-disabled");
    await c.definitions.patch("test", "crm", {
      expectedVersion: (await c.definitions.viewForOperators("crm")).version,
      enabled: true,
    });
    await c.connections.checkout(a.principal, "crm");

    const redefined = await c.definitions.redefine(
      "test",
      "crm",
      oauthDefinition({
        expectedVersion: (await c.definitions.viewForOperators("crm")).version,
        apiHosts: [`${provider.origin}/v2`],
      }),
    );
    assert.equal(redefined.generation, 2);
    assert.equal(redefined.connectionsEnded, 1);
    const ended = await db.selectFrom("connections").selectAll().executeTakeFirstOrThrow();
    assert.equal(ended.status, "disconnected");
    assert.equal(ended.sealed, null);
    assert.equal(ended.disconnect_reason, "redefined");
    assert.equal(await code(c.connections.checkout(a.principal, "crm")), "not-connected");
    // The client secret is kept across a redefinition; the same ID works again after reconnecting.
    await connect(a, "crm");
    await c.connections.checkout(a.principal, "crm");

    const retired = await c.definitions.retire("test", "crm", {
      expectedVersion: (await c.definitions.viewForOperators("crm")).version,
    });
    assert.equal(retired.connectionsEnded, 1);
    assert.equal(await code(c.connections.checkout(a.principal, "crm")), "definition-disabled");
    assert.equal(
      await db.selectFrom("definition_secrets").select("field").executeTakeFirst(),
      undefined,
    );
    assert.equal(
      (
        await db
          .selectFrom("connections")
          .select("sealed")
          .where("status", "<>", "disconnected")
          .execute()
      ).length,
      0,
    );
    assert.equal(await code(c.definitions.create("test", oauthDefinition())), "definition-exists");
    assert.equal(
      await code(
        c.definitions.patch("test", "crm", {
          expectedVersion: (await c.definitions.viewForOperators("crm")).version,
          enabled: true,
        }),
      ),
      "definition-retired",
    );
  });

  test("V11 a definition changed during setup fails the callback with definition-changed", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    await c.definitions.create("test", oauthDefinition());
    await setClientSecret(op, "crm");
    const started = await c.connections.startConnect(a.principal, "crm", "personal");
    assert.equal(started.kind, "redirect");
    const url = await c.connections.beginConnect(started.transactionId, a.session);
    await c.definitions.redefine(
      "test",
      "crm",
      oauthDefinition({
        expectedVersion: (await c.definitions.viewForOperators("crm")).version,
        scopes: ["other"],
      }),
    );
    const query = provider.authorize(url);
    assert.equal(
      await code(c.connections.completeConnect({ query, session: a.session })),
      "definition-changed",
    );
    const tx = await db.selectFrom("connect_transactions").selectAll().executeTakeFirstOrThrow();
    assert.equal(tx.failure, "definition-changed");
    assert.equal(await db.selectFrom("connections").select("id").executeTakeFirst(), undefined);

    // Redefinition between the token exchange and storing is caught by the generation recheck.
    const second = await c.connections.startConnect(a.principal, "crm", "personal");
    assert.equal(second.kind, "redirect");
    const url2 = await c.connections.beginConnect(second.transactionId, a.session);
    const query2 = provider.authorize(url2);
    provider.faults = { delayMs: 300 };
    const pending = c.connections.completeConnect({ query: query2, session: a.session });
    await new Promise((r) => setTimeout(r, 100));
    await c.definitions.redefine(
      "test",
      "crm",
      oauthDefinition({
        expectedVersion: (await c.definitions.viewForOperators("crm")).version,
        scopes: ["third"],
      }),
    );
    assert.equal(await code(pending), "definition-changed");
    assert.equal(await db.selectFrom("connections").select("id").executeTakeFirst(), undefined);
  });

  test("V12 two replicas see a definition change on their next checkout", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    const replica = connectionsHarness(db, { keys, outbound: h.outbound, clock: h.clock });
    await c.definitions.create("test", oauthDefinition());
    await setClientSecret(op, "crm");
    await connect(a, "crm");
    await replica.connections.checkout(a.principal, "crm");
    await c.definitions.patch("test", "crm", {
      expectedVersion: (await c.definitions.viewForOperators("crm")).version,
      enabled: false,
    });
    // The replica's cache is still fresh, yet the checkout's own query sees the disabled flag.
    assert.equal(
      await code(replica.connections.checkout(a.principal, "crm")),
      "definition-disabled",
    );
    await c.definitions.patch("test", "crm", {
      expectedVersion: (await c.definitions.viewForOperators("crm")).version,
      enabled: true,
      audience: [],
    });
    h.clock.offsetMs += 1100;
    assert.equal(await code(replica.connections.checkout(a.principal, "crm")), "not-in-audience");
    assert.equal((await replica.definitions.get("crm"))?.audience.length, 0);
    await c.definitions.patch("test", "crm", {
      expectedVersion: (await c.definitions.viewForOperators("crm")).version,
      audience: [siteId],
    });
    await c.definitions.redefine(
      "test",
      "crm",
      oauthDefinition({
        expectedVersion: (await c.definitions.viewForOperators("crm")).version,
        scopes: ["x"],
      }),
    );
    // A redefinition is seen immediately too: the generation moved, so the stale connection is not issued.
    assert.equal(await code(replica.connections.checkout(a.principal, "crm")), "not-connected");
    assert.equal((await replica.definitions.current({ force: true })).get("crm")?.generation, 2);
  });

  test("operator setup advertises Connect only for enabled, unretired definitions", async () => {
    await c.definitions.create("test", oauthDefinition({ ownership: "shared" }));
    let view = await c.definitions.viewForOperators("crm");
    assert.ok(view.setup.actions.includes("connect"));
    await c.definitions.patch("test", "crm", { expectedVersion: view.version, enabled: false });
    view = await c.definitions.viewForOperators("crm");
    assert.equal(view.setup.actions.includes("connect"), false);
    await c.definitions.patch("test", "crm", { expectedVersion: view.version, enabled: true });
    view = await c.definitions.viewForOperators("crm");
    assert.ok(view.setup.actions.includes("connect"));
    await c.definitions.retire("test", "crm", { expectedVersion: view.version });
    assert.equal(
      (await c.definitions.viewForOperators("crm")).setup.actions.includes("connect"),
      false,
    );
  });

  test("operator definition summaries batch metadata without loading disconnected history", async (t) => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    const b = await person(bob);
    const now = h.clock.now();
    t.mock.method(h.clock, "now", () => new Date(now));
    for (let i = 0; i < 25; i++)
      await c.definitions.create(
        "test",
        oauthDefinition({
          id: `report-${String(i).padStart(2, "0")}`,
          ownership: i % 2 ? "personal" : "shared",
          secrets: { clientSecret: provider.clientSecret },
          ...(i === 0 ? { reauthorizationInterval: 60 } : {}),
        }),
      );
    await connect(op, "report-00", "shared");
    await connect(a, "report-01");
    await connect(b, "report-01");
    await connect(op, "report-02", "shared");
    const redefined = await c.definitions.redefine(
      "test",
      "report-02",
      oauthDefinition({
        id: "report-02",
        ownership: "shared",
        expectedVersion: 1,
      }),
    );
    assert.equal(redefined.view.connectionCounts.disconnected, 1);
    await db
      .updateTable("connections")
      .set({ authorized_at: new Date(now.getTime() - 60_000) })
      .where("definition_id", "=", "report-00")
      .execute();
    await db
      .updateTable("connections")
      .set({ credential_expires_at: now })
      .where("definition_id", "=", "report-01")
      .execute();
    await db
      .updateTable("connections")
      .set({ oauth_nonrenewable: true })
      .where("definition_id", "=", "report-01")
      .where("owner_identity_id", "=", a.principal.identityId)
      .execute();
    await sql`insert into connections (definition_id, generation, status, sealed, authorized_at, disconnected_at, updated_at)
      select id, 1, 'disconnected', null, ${now}, ${now}, ${now}
      from definitions cross join generate_series(1, 200)`.execute(db);
    await c.definitions.retire("test", "report-24", { expectedVersion: 1 });
    let reads = 0;
    let returnedRows = 0;
    const observer: KyselyPlugin = {
      transformQuery(args) {
        if (args.node.kind === "SelectQueryNode") reads++;
        return args.node;
      },
      async transformResult(args) {
        returnedRows += args.result.rows.length;
        return args.result;
      },
    };
    const observed = connectionsHarness(db.withPlugin(observer), {
      keys,
      outbound: h.outbound,
      clock: h.clock,
    });
    t.mock.method(observed.sealer, "open", () =>
      assert.fail("safe views must not open credentials"),
    );
    const driverParameters: unknown[] = [];
    const query = pg.Client.prototype.query;
    const trace = t.mock.method(
      pg.Client.prototype,
      "query",
      function (this: pg.Client, ...args: unknown[]) {
        if (typeof args[0] === "string" && args[0].startsWith("select") && Array.isArray(args[1]))
          driverParameters.push(...args[1]);
        return Reflect.apply(query, this, args);
      },
    );
    const started = performance.now();
    const listed = await observed.definitions.listForOperators();
    trace.mock.restore();
    t.diagnostic(
      JSON.stringify({
        definitions: listed.length,
        historyRows: 5001,
        reads,
        returnedRows,
        parameters: driverParameters.length,
        elapsedMs: performance.now() - started,
      }),
    );
    assert.equal(listed.length, 25);
    for (const view of listed) {
      assert.deepEqual(view, await c.definitions.viewForOperators(view.id));
      assert.equal(view.secrets.clientSecret.set, !view.retired);
      assert.equal(view.secrets.clientSecret.setAt, view.retired ? null : now.toISOString());
      assert.deepEqual(
        view.connectionCounts,
        view.id === "report-00"
          ? { connected: 0, needsAuthorization: 1, disconnected: 200 }
          : view.id === "report-01"
            ? { connected: 1, needsAuthorization: 1, disconnected: 200 }
            : {
                connected: 0,
                needsAuthorization: 0,
                disconnected: view.id === "report-02" ? 201 : 200,
              },
      );
    }
    assert.deepEqual(listed[0]?.credential, { set: true, setAt: now.toISOString() });
    assert.equal(listed[0]?.setup.state, "needs-setup");
    assert.equal(listed[1]?.setup.state, "ready");
    assert.equal(listed[2]?.generation, 2);
    const patched = await c.definitions.patch("test", "report-01", {
      expectedVersion: 1,
      displayName: "Updated",
    });
    assert.deepEqual(patched.connectionCounts, listed[1]?.connectionCounts);
    assert.equal(listed.at(-1)?.retired, true);
    assert.ok(
      driverParameters.length <= 4,
      `expected bounded parameters for 25 definitions, got ${driverParameters.length}`,
    );
    assert.ok(reads <= 4, `expected bounded reads for 25 definitions, got ${reads}`);
    assert.ok(
      returnedRows <= 80,
      `expected metadata and aggregated history, got ${returnedRows} rows`,
    );
  });

  test("operator definition summaries retain one database snapshot during retirement", async () => {
    await c.definitions.create(
      "test",
      oauthDefinition({
        ownership: "shared",
        secrets: { clientSecret: provider.clientSecret },
      }),
    );
    const op = await person(operatorUser, true);
    await connect(op, "crm", "shared");
    const expected = await c.definitions.listForOperators();
    const definitionReads = new Set<object>();
    const observer: KyselyPlugin = {
      transformQuery(args) {
        if (
          args.node.kind === "SelectQueryNode" &&
          JSON.stringify(args.node.from).includes('"name":"definitions"')
        )
          definitionReads.add(args.queryId);
        return args.node;
      },
      async transformResult(args) {
        if (definitionReads.delete(args.queryId))
          await c.definitions.retire("test", "crm", { expectedVersion: expected[0]!.version });
        return args.result;
      },
    };
    const observed = connectionsHarness(db.withPlugin(observer), {
      keys,
      outbound: h.outbound,
      clock: h.clock,
    });
    assert.deepEqual(await observed.definitions.listForOperators(), expected);
    const retired = await c.definitions.viewForOperators("crm");
    assert.equal(retired.retired, true);
    assert.equal(retired.secrets.clientSecret.set, false);
    assert.deepEqual(retired.connectionCounts, {
      connected: 0,
      needsAuthorization: 0,
      disconnected: 1,
    });
  });

  test("operator definition summaries use one authorization observation time", async (t) => {
    const now = h.clock.now();
    t.mock.method(h.clock, "now", () => new Date(now));
    for (const id of ["first", "second"])
      await c.definitions.create(
        "test",
        oauthDefinition({
          id,
          ownership: "shared",
          authentication: { method: "static" },
          reauthorizationInterval: 60,
          credential: { kind: "token", value: "test-token" },
        }),
      );
    let observations = 0;
    t.mock.method(h.clock, "now", () => new Date(now.getTime() + 59_999 + observations++));
    const listed = await c.definitions.listForOperators();
    assert.deepEqual(
      listed.map((d) => [d.setup.state, d.connectionCounts.connected]),
      [
        ["ready", 1],
        ["ready", 1],
      ],
    );
    assert.equal(observations, 1);
  });

  test("V13 personal checkout never returns a shared connection", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    const b = await person(bob);
    await c.definitions.create("test", oauthDefinition({ id: "crm-shared", ownership: "shared" }));
    await c.definitions.create("test", oauthDefinition({ id: "crm-mine" }));
    await setClientSecret(op, "crm-shared");
    await setClientSecret(op, "crm-mine");
    await connect(op, "crm-shared", "shared");
    // Everyone in the audience uses the shared connection.
    assert.equal(
      applied(await c.connections.checkout(a.principal, "crm-shared")).headers[0]?.[1],
      "Bearer a-1",
    );
    assert.equal(
      applied(await c.connections.checkout(b.principal, "crm-shared")).headers[0]?.[1],
      "Bearer a-1",
    );
    // The personal definition has no fallback to anything shared, and each person sees only their own.
    assert.equal(await code(c.connections.checkout(a.principal, "crm-mine")), "not-connected");
    await connect(a, "crm-mine");
    assert.equal(
      applied(await c.connections.checkout(a.principal, "crm-mine")).headers[0]?.[1],
      "Bearer a-2",
    );
    assert.equal(await code(c.connections.checkout(b.principal, "crm-mine")), "not-connected");
    // A shared definition is never connected by a viewer, nor a personal one by an operator for others.
    assert.equal(
      await code(c.connections.startConnect(a.principal, "crm-shared", "personal")),
      "shared-definition",
    );
    assert.equal(
      await code(c.connections.startConnect(op.principal, "crm-mine", "shared")),
      "personal-definition",
    );
    const listed = await c.connections.listForApp(b.principal);
    assert.deepEqual(
      listed.map((d) => [d.id, d.ownership, d.status]),
      [
        ["crm-mine", "personal", "not-connected"],
        ["crm-shared", "shared", "connected"],
      ],
    );
  });

  for (const ownership of ["shared", "personal"] as const) {
    for (const renewal of ["unmapped", "omitted", "renewable", "nonexpiring"] as const) {
      test(`${ownership} OAuth readiness follows actual expiry with ${renewal} renewal`, async (t) => {
        const op = await person(operatorUser, true);
        const viewer = await person(alice);
        const owner = ownership === "shared" ? op : viewer;
        const authentication = oauthAuthentication(provider);
        if (renewal === "unmapped") delete authentication.response.mapping.refreshToken;
        if (renewal === "omitted" || renewal === "nonexpiring") provider.issuesRefreshToken = false;
        if (renewal === "nonexpiring") delete authentication.response.mapping.expiresIn;
        provider.expiresIn = 30;
        await c.definitions.create("test", oauthDefinition({ ownership, authentication }));
        await setClientSecret(op, "crm");
        await connect(owner, "crm", ownership);
        const stored = await db.selectFrom("connections").selectAll().executeTakeFirstOrThrow();
        const expiry = stored.credential_expires_at?.getTime() ?? h.clock.now().getTime() + 30_000;
        let time = expiry - 1;
        t.mock.method(h.clock, "now", () => new Date(time));
        const observations = new Operations({
          signInLimitSeconds: 7 * 86400,
          db,
          clock: h.clock,
          log: new Log(() => {}),
          instanceId: "oauth-readiness",
          role: "api",
          startedAt: h.clock.now(),
          eventsEnabled: false,
          eventsReady: () => false,
          version: "test",
        });
        async function assertReadiness(needsAuthorization: boolean) {
          const opening = t.mock.method(c.sealer, "open", () => {
            assert.fail("safe reads must not open credentials");
          });
          try {
            const status = needsAuthorization ? "needs-authorization" : "connected";
            assert.equal((await c.connections.listForApp(viewer.principal))[0]?.status, status);
            const definition = await c.definitions.viewForOperators("crm");
            assert.equal(
              definition.setup.state,
              ownership === "shared" && needsAuthorization ? "needs-setup" : "ready",
            );
            assert.deepEqual(definition.connectionCounts, {
              connected: needsAuthorization ? 0 : 1,
              needsAuthorization: needsAuthorization ? 1 : 0,
              disconnected: 0,
            });
            assert.deepEqual(
              (await c.definitions.listForOperators())[0]?.connectionCounts,
              definition.connectionCounts,
            );
            assert.equal((await c.connections.listConnections())[0]?.status, status);
            assert.equal((await c.connections.listConnections({ status })).length, 1);
            assert.equal(
              (
                await c.connections.listConnections({
                  status: needsAuthorization ? "connected" : "needs-authorization",
                })
              ).length,
              0,
            );
            assert.deepEqual((await observations.status()).connections.value, {
              connected: needsAuthorization ? 0 : 1,
              "needs-authorization": needsAuthorization ? 1 : 0,
              disconnected: 0,
            });
          } finally {
            opening.mock.restore();
          }
        }
        await assertReadiness(false);
        if (renewal !== "renewable")
          assert.equal(
            applied(await c.connections.checkout(viewer.principal, "crm")).headers[0]?.[1],
            "Bearer a-1",
          );
        time = expiry;
        const needsAuthorization = renewal === "unmapped" || renewal === "omitted";
        const requests = provider.tokenRequests.length;
        await assertReadiness(needsAuthorization);
        assert.equal(
          provider.tokenRequests.length,
          requests,
          "safe reads do not contact the provider",
        );
        assert.equal(
          (await db.selectFrom("connections").select("status").executeTakeFirstOrThrow()).status,
          "connected",
          "safe reads do not mutate custody",
        );
        if (needsAuthorization) {
          assert.equal(
            await code(c.connections.checkout(viewer.principal, "crm")),
            "needs-authorization",
          );
          assert.equal(
            (
              await db
                .selectFrom("connections")
                .select("disconnect_reason")
                .executeTakeFirstOrThrow()
            ).disconnect_reason,
            "expired",
          );
          assert.equal(provider.tokenRequests.length, requests);
        } else {
          provider.issuesRefreshToken = false;
          const lease = await c.connections.checkout(viewer.principal, "crm");
          assert.equal(
            applied(lease).headers[0]?.[1],
            renewal === "renewable" ? "Bearer a-2" : "Bearer a-1",
          );
          await assertReadiness(false);
        }
      });
    }
  }

  test("OAuth interval expiry keeps its reason when nonrenewable token expiry overlaps", async () => {
    const op = await person(operatorUser, true);
    const viewer = await person(alice);
    provider.issuesRefreshToken = false;
    provider.expiresIn = 60;
    await c.definitions.create("test", oauthDefinition({ reauthorizationInterval: 60 }));
    await setClientSecret(op, "crm");
    await connect(viewer, "crm");
    h.clock.offsetMs += 61_000;
    assert.equal(
      await code(c.connections.checkout(viewer.principal, "crm")),
      "needs-authorization",
    );
    assert.equal(
      (await db.selectFrom("connections").select("disconnect_reason").executeTakeFirstOrThrow())
        .disconnect_reason,
      "reauthorization-interval",
    );
  });

  test("V14 concurrent refreshes on two replicas call the token endpoint once", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    const replica = connectionsHarness(db, { keys, outbound: h.outbound, clock: h.clock });
    await c.definitions.create("test", oauthDefinition());
    await setClientSecret(op, "crm");
    provider.expiresIn = 30;
    await connect(a, "crm");
    const authorizedAt = (
      await db.selectFrom("connections").select("authorized_at").executeTakeFirstOrThrow()
    ).authorized_at;
    provider.tokenRequests = [];
    h.clock.offsetMs += 28_000;
    provider.expiresIn = 3600;
    provider.faults = { delayMs: 150 };
    const leases = await Promise.all([
      c.connections.checkout(a.principal, "crm"),
      replica.connections.checkout(a.principal, "crm"),
      c.connections.checkout(a.principal, "crm"),
      replica.connections.checkout(a.principal, "crm"),
    ]);
    assert.equal(provider.tokenRequests.filter((r) => r.grantType === "refresh_token").length, 1);
    for (const lease of leases) assert.equal(applied(lease).headers[0]?.[1], "Bearer a-2");
    const row = await db.selectFrom("connections").selectAll().executeTakeFirstOrThrow();
    assert.equal(row.authorized_at.getTime(), authorizedAt.getTime());
    assert.ok((row.credential_expires_at as Date).getTime() > Date.now() + 3000_000);
  });

  test("a database disconnect during refresh rejects checkout without losing unrelated work", async () => {
    const op = await person(operatorUser, true);
    const viewer = await person(alice);
    await c.definitions.create("test", oauthDefinition());
    await setClientSecret(op, "crm");
    provider.expiresIn = 30;
    await connect(viewer, "crm");
    const before = await db
      .selectFrom("connections")
      .select(["sealed", "status"])
      .executeTakeFirstOrThrow();
    h.clock.offsetMs += 28_000;
    provider.tokenRequests = [];
    provider.faults = { delayMs: 500 };
    const checkout = assert.rejects(c.connections.checkout(viewer.principal, "crm"));
    await until(() => provider.tokenRequests.length === 1, "refresh request");
    const waiting = await sql<{ pid: number }>`select pid from pg_stat_activity
      where datname = current_database() and state = 'idle in transaction'`.execute(db);
    assert.equal(waiting.rows.length, 1);
    await sql`select pg_terminate_backend(${waiting.rows[0]?.pid})`.execute(db);
    // Other requests can still use the database while the refresh is waiting on its provider.
    assert.equal((await sql<{ ok: number }>`select 1 as ok`.execute(db)).rows[0]?.ok, 1);
    await checkout;
    assert.deepEqual(
      await db.selectFrom("connections").select(["sealed", "status"]).executeTakeFirstOrThrow(),
      before,
    );
    assert.equal(provider.tokenRequests.length, 1);
  });

  test("V14 a rejected refresh needs authorization; an unknown outcome keeps the credential", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    await c.definitions.create("test", oauthDefinition());
    await setClientSecret(op, "crm");
    provider.expiresIn = 30;
    await connect(a, "crm");
    const before = (await db.selectFrom("connections").select("sealed").executeTakeFirstOrThrow())
      .sealed;
    h.clock.offsetMs += 28_000;
    provider.faults = { drop: true };
    assert.equal(await code(c.connections.checkout(a.principal, "crm")), "refresh-uncertain");
    provider.faults = { status: 503 };
    assert.equal(await code(c.connections.checkout(a.principal, "crm")), "refresh-uncertain");
    const kept = await db
      .selectFrom("connections")
      .select(["sealed", "status"])
      .executeTakeFirstOrThrow();
    assert.deepEqual(kept, { sealed: before, status: "connected" });
    provider.faults = { rejectRefresh: true };
    assert.equal(await code(c.connections.checkout(a.principal, "crm")), "needs-authorization");
    assert.equal(
      (await db.selectFrom("connections").select("status").executeTakeFirstOrThrow()).status,
      "needs-authorization",
    );
    assert.equal(await code(c.connections.checkout(a.principal, "crm")), "needs-authorization");
    provider.faults = {};
    await connect(a, "crm");
    await c.connections.checkout(a.principal, "crm");
  });

  test("consent denial and sign-in mismatch do not count a token exchange failure", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    const b = await person(bob);
    await c.definitions.create("test", oauthDefinition());
    await setClientSecret(op, "crm");
    const failures: string[] = [];
    const observed = connectionsHarness(db, {
      keys,
      outbound: h.outbound,
      clock: h.clock,
      metrics: { recordCredentialFailure: (id, operation) => failures.push(`${id}:${operation}`) },
    });
    for (const mismatch of [false, true]) {
      const started = await observed.connections.startConnect(a.principal, "crm", "personal");
      const url = await observed.connections.beginConnect(started.transactionId, a.session);
      const query = provider.authorize(url);
      query.set("error", "access_denied");
      assert.equal(
        await code(
          observed.connections.completeConnect({
            query,
            session: mismatch ? b.session : a.session,
          }),
        ),
        mismatch ? "identity-mismatch" : "authorization-denied",
      );
    }
    assert.deepEqual(failures, []);
    assert.equal(provider.tokenRequests.length, 0);
    provider.faults.status = 500;
    await assert.rejects(connect(a, "crm", "personal", observed));
    assert.deepEqual(failures, ["crm:exchange"]);
    assert.equal(provider.tokenRequests.length, 1);
  });

  test("V15 a connect page refuses a sign-in cookie whose identity does not match the transaction", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    const b = await person(bob);
    await c.definitions.create("test", oauthDefinition());
    await setClientSecret(op, "crm");
    const started = await c.connections.startConnect(a.principal, "crm", "personal");
    assert.equal(started.kind, "redirect");
    assert.match(started.url, /^https:\/\/service\.test\/connect\//);
    // Bob opens Alice's link.
    assert.equal(
      await code(c.connections.beginConnect(started.transactionId, b.session)),
      "identity-mismatch",
    );
    const url = await c.connections.beginConnect(started.transactionId, a.session);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("scope"), "read");
    assert.equal(url.searchParams.get("redirect_uri"), "https://service.test/v1/oauth/callback");
    // The callback lands in Bob's browser.
    const query = provider.authorize(url);
    assert.equal(
      await code(c.connections.completeConnect({ query, session: b.session })),
      "identity-mismatch",
    );
    assert.equal(
      await code(c.connections.completeConnect({ query, session: a.session })),
      "connect-transaction-invalid",
    );
    assert.equal(await db.selectFrom("connections").select("id").executeTakeFirst(), undefined);
    // A shared connect needs an operator sign-in even with a matching identity.
    await c.definitions.create("test", oauthDefinition({ id: "crm-shared", ownership: "shared" }));
    await setClientSecret(op, "crm-shared");
    const shared = await c.connections.startConnect(op.principal, "crm-shared", "shared");
    assert.equal(shared.kind, "redirect");
    assert.equal(
      await code(c.connections.beginConnect(shared.transactionId, a.session)),
      "identity-mismatch",
    );
  });

  test("static credentials, placements, write-only custody and disconnect", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    await c.definitions.create("test", {
      id: "keyed",
      displayName: "Keyed",
      authentication: { method: "static" },
      ownership: "personal",
      apiHosts: [`${provider.origin}/api`],
      credentialPlacement: { kind: "query", name: "api_key" },
      audience: [siteId],
    });
    assert.equal(await code(c.connections.checkout(a.principal, "keyed")), "not-connected");
    const listed = await c.connections.setPersonalCredential(a.principal, "keyed", {
      kind: "token",
      value: "k-123",
    });
    assert.equal(listed?.status, "connected");
    assert.equal(
      applied(await c.connections.checkout(a.principal, "keyed"), "/v1/x?api_key=old&y=1").target,
      "/v1/x?y=1&api_key=k-123",
    );
    const dump = JSON.stringify(await db.selectFrom("connections").selectAll().execute());
    assert.ok(!dump.includes("k-123"));

    await c.definitions.create("test", {
      id: "keyed-shared",
      displayName: "Keyed shared",
      authentication: { method: "static" },
      ownership: "shared",
      apiHosts: [`${provider.origin}/api`],
      credentialPlacement: { kind: "header", name: "X-Api-Key", prefix: "Key " },
      audience: [siteId],
    });
    assert.equal(
      await code(
        c.connections.setPersonalCredential(a.principal, "keyed-shared", {
          kind: "token",
          value: "nope",
        }),
      ),
      "shared-definition",
    );
    await c.definitions.setSecrets("test", "keyed-shared", {
      expectedVersion: (await c.definitions.viewForOperators("keyed-shared")).version,
      credential: { kind: "token", value: "shared-key" },
    });
    const request: OutgoingRequest = {
      target: "/x",
      headers: [
        ["x-api-key", "app-sent"],
        ["accept", "*/*"],
      ],
    };
    (await c.connections.checkout(a.principal, "keyed-shared")).apply(request);
    assert.deepEqual(request.headers, [
      ["accept", "*/*"],
      ["X-Api-Key", "Key shared-key"],
    ]);

    assert.equal(await c.connections.disconnectOwn(a.principal, "keyed"), true);
    assert.equal(await code(c.connections.checkout(a.principal, "keyed")), "not-connected");
    assert.equal(await c.connections.disconnectOwn(a.principal, "keyed"), false);
    const [shared] = await c.connections.listConnections({ definitionId: "keyed-shared" });
    assert.ok(shared);
    assert.equal(await c.connections.disconnectAny(op.principal, shared.id), true);
    assert.equal(await code(c.connections.checkout(a.principal, "keyed-shared")), "not-connected");
  });

  test("audience pruning, reauthorization interval and credentialless definitions", async () => {
    const op = await person(operatorUser, true);
    const a = await person(alice);
    await c.definitions.create("test", oauthDefinition({ reauthorizationInterval: 600 }));
    await setClientSecret(op, "crm");
    await connect(a, "crm");
    h.clock.offsetMs += 601_000;
    assert.equal(await code(c.connections.checkout(a.principal, "crm")), "needs-authorization");
    h.clock.offsetMs = 0;

    await c.definitions.create("test", {
      id: "open-data",
      displayName: "Open data",
      authentication: { method: "none" },
      ownership: "shared",
      apiHosts: [`${provider.origin}/api`],
      audience: [siteId],
    });
    const lease = await c.connections.checkout(a.principal, "open-data");
    assert.equal(lease.connectionId, null);
    assert.deepEqual(applied(lease).headers, []);

    const other = await addSite(db, "test", { deploymentId: DEPLOYMENT, contentUrl: "beta" });
    await c.definitions.patch("test", "open-data", {
      expectedVersion: 1,
      audience: [siteId, other.id],
    });
    await removeSite(db, "test", other.id);
    h.clock.offsetMs += 1100;
    assert.deepEqual((await c.definitions.get("open-data"))?.audience, [siteId]);
  });

  test("withdrawn Tableau access blocks an OAuth callback before the provider exchange", async () => {
    const a = await person(alice);
    await c.definitions.create("test", oauthDefinition());
    await setClientSecret(a, "crm");
    const started = await c.connections.startConnect(a.principal, "crm", "personal");
    const query = provider.authorize(
      await c.connections.beginConnect(started.transactionId, a.session),
    );
    await setSiteEnabled(db, "test", a.principal.trustedSiteId, false);
    assert.equal(
      await code(c.connections.completeConnect({ query, session: a.session })),
      "site-not-trusted",
    );
    assert.equal(provider.tokenRequests.length, 0);
    assert.equal((await c.connections.listConnections()).length, 0);
  });

  test("a shared OAuth grant is not published if the operator loses admission during exchange", async (t) => {
    const op = await person(operatorUser, true);
    await c.definitions.create("test", oauthDefinition({ ownership: "shared" }));
    await setClientSecret(op, "crm");
    const { group, replica } = await restrict(op.principal);
    revokeOnResponse(t, group);
    assert.equal(await code(connect(op, "crm", "shared", replica)), "admission-denied");
    assert.equal(provider.tokenRequests.length, 1);
    assert.deepEqual(await db.selectFrom("connections").select("id").execute(), []);
    const setup = await db
      .selectFrom("connect_transactions")
      .select(["status", "failure", "pkce_verifier", "state_hash"])
      .executeTakeFirstOrThrow();
    assert.deepEqual(setup, {
      status: "failed",
      failure: "admission-denied",
      pkce_verifier: null,
      state_hash: null,
    });
    const decision = await db
      .selectFrom("admission_decisions")
      .select("allowed")
      .where("identity_id", "=", op.principal.identityId)
      .executeTakeFirstOrThrow();
    assert.equal(decision.allowed, false);
  });

  test("a shared OAuth connect cannot be finished by an operator removed during consent", async () => {
    const op = await person(operatorUser, true);
    await c.definitions.create("test", oauthDefinition({ id: "crm-shared", ownership: "shared" }));
    await setClientSecret(op, "crm-shared");
    const started = await c.connections.startConnect(op.principal, "crm-shared", "shared");
    assert.equal(started.kind, "redirect");
    const url = await c.connections.beginConnect(started.transactionId, op.session);
    const query = provider.authorize(url);
    // Another operator removes this one while the provider shows its consent screen.
    await addOperator(db, "test", {
      deploymentId: DEPLOYMENT,
      siteContentUrl: "alpha",
      username: "other@example.com",
    });
    const self = (await listOperators(db)).find((o) => o.username === operatorUser.userName);
    assert.ok(self);
    await removeOperator(db, "test", self.id);
    assert.equal(
      await code(c.connections.completeConnect({ query, session: op.session })),
      "operator-required",
    );
    assert.equal(await db.selectFrom("connections").select("id").executeTakeFirst(), undefined);
    const tx = await db
      .selectFrom("connect_transactions")
      .select(["status", "failure"])
      .where("id", "=", started.transactionId)
      .executeTakeFirstOrThrow();
    assert.deepEqual(tx, { status: "failed", failure: "operator-required" });
  });

  test("an operator removal that races the shared connect commit waits for it, never slips past", async () => {
    const op = await person(operatorUser, true);
    await c.definitions.create("test", oauthDefinition({ id: "crm-shared", ownership: "shared" }));
    await setClientSecret(op, "crm-shared");
    await addOperator(db, "test", {
      deploymentId: DEPLOYMENT,
      siteContentUrl: "alpha",
      username: "other@example.com",
    });
    const self = (await listOperators(db)).find((o) => o.username === operatorUser.userName);
    assert.ok(self);
    const started = await c.connections.startConnect(op.principal, "crm-shared", "shared");
    assert.equal(started.kind, "redirect");
    const query = provider.authorize(
      await c.connections.beginConnect(started.transactionId, op.session),
    );
    // A separate session holds the connection slot lock, so the commit transaction stops just
    // after it has read the operator's authority. The removal runs inside that window.
    const slot = `connection:crm-shared:shared`;
    await db.connection().execute(async (holder) => {
      await sql`select pg_advisory_lock(hashtextextended(${slot}, 0))`.execute(holder);
      const waiting = async (lockType: string) =>
        Number(
          (
            await sql<{
              n: string;
            }>`select count(*) as n from pg_locks where not granted and locktype = ${lockType}`.execute(
              db,
            )
          ).rows[0]?.n,
        ) > 0;
      const connecting = c.connections.completeConnect({ query, session: op.session });
      await until(() => waiting("advisory"), "the commit to reach the slot lock");
      let removed = false;
      const removal = removeOperator(db, "test", self.id).then(() => {
        removed = true;
      });
      // Either the removal commits at once, or it waits on the operator row the commit holds.
      await until(
        async () => removed || (await waiting("transactionid")) || (await waiting("tuple")),
        "the removal to commit or wait",
      );
      assert.equal(removed, false, "the removal must wait for the shared connect to commit");
      await sql`select pg_advisory_unlock(hashtextextended(${slot}, 0))`.execute(holder);
      await connecting;
      await removal;
    });
    // The connect committed while the operator still held authority; the removal followed it.
    assert.equal(
      (
        await db
          .selectFrom("connections")
          .select("id")
          .where("definition_id", "=", "crm-shared")
          .execute()
      ).length,
      1,
    );
    assert.equal(
      (await listOperators(db)).some((o) => o.id === self.id),
      false,
    );
  });

  test("disconnect uses its captured revocation destination even across redefinition and keeps local deletion on failure", async () => {
    const a = await person(alice);
    const original = {
      id: "rev",
      displayName: "Revocable",
      ownership: "personal",
      authentication: { method: "static" },
      apiHosts: [`${provider.origin}/api`],
      audience: [siteId],
      privateHosts: true,
      revocation: {
        url: `${provider.origin}/api/revoke`,
        method: "POST",
        credential: "accessToken",
        encoding: "form",
        response: { successStatuses: [200] },
      },
    };
    await c.definitions.create("test", original);
    await c.connections.setPersonalCredential(a.principal, "rev", { kind: "token", value: "k-1" });
    let redefined: Promise<unknown> | undefined;
    provider.apiHandler = (_req, res) => {
      redefined = c.definitions.redefine("test", "rev", {
        ...original,
        expectedVersion: 1,
        revocation: { ...original.revocation, url: `${provider.origin}/api/elsewhere` },
      });
      res.writeHead(500).end();
    };
    assert.equal(await c.connections.disconnectOwn(a.principal, "rev"), true);
    await redefined;
    assert.equal(provider.apiRequests[0]?.url, "/api/revoke");
    assert.equal(provider.apiRequests[0]?.headers.authorization, "Bearer k-1");
    assert.equal(
      (await c.connections.listConnections({ definitionId: "rev" }))[0]?.status,
      "disconnected",
    );
    assert.ok(
      await db
        .selectFrom("audit")
        .select("id")
        .where("action", "=", "connection.revoke-failed")
        .executeTakeFirst(),
    );
  });

  test("two first connections for the same slot at once leave one live connection", async () => {
    const a = await person(alice);
    await c.definitions.create("test", {
      id: "keyed",
      displayName: "Keyed",
      authentication: { method: "static" },
      ownership: "personal",
      apiHosts: [`${provider.origin}/api`],
      audience: [siteId],
    });
    const other = connectionsHarness(db, { keys, outbound: h.outbound, clock: h.clock });
    await Promise.all([
      c.connections.setPersonalCredential(a.principal, "keyed", { kind: "token", value: "k-1" }),
      other.connections.setPersonalCredential(a.principal, "keyed", {
        kind: "token",
        value: "k-2",
      }),
    ]);
    const live = await db
      .selectFrom("connections")
      .select("id")
      .where("status", "<>", "disconnected")
      .execute();
    assert.equal(live.length, 1);
  });
});
