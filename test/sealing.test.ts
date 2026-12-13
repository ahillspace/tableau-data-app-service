import assert from "node:assert/strict";
import test from "node:test";
import type { KyselyPlugin } from "kysely";
import { definitionSecretRecordId, reseal } from "../src/sealing/reseal.ts";
import { Sealer } from "../src/sealing/sealer.ts";
import { freshDatabase, testKeys } from "./support/db.ts";

test("V9: a sealed value opens only with the same purpose and record ID", () => {
  const sealer = new Sealer(testKeys("k1"));
  const sealed = sealer.seal("credential", "conn-1", "token-value");
  assert.equal(sealer.open("credential", "conn-1", sealed), "token-value");
  assert.throws(() => sealer.open("credential", "conn-2", sealed), {
    code: "credential-unavailable",
  });
  assert.throws(() => sealer.open("client-secret", "conn-1", sealed), {
    code: "credential-unavailable",
  });
  assert.throws(
    () => sealer.open("credential", "conn-1", { ...sealed, keyId: "k9" }),
    (error: Error) => error.message.includes("k9") && !error.message.includes("token-value"),
  );
  const tampered = { ...sealed, ciphertext: Buffer.from("x").toString("base64url") };
  assert.throws(() => sealer.open("credential", "conn-1", tampered), {
    code: "credential-unavailable",
  });
});

test("V9: the key ID is bound, so relabelling a value with another key fails", () => {
  const keys = testKeys("k1", "k2");
  const sealer = new Sealer(keys);
  const sealed = sealer.seal("credential", "c", "v");
  assert.equal(sealed.keyId, "k2");
  assert.throws(() => sealer.open("credential", "c", { ...sealed, keyId: "k1" }));
});

async function resealFixture() {
  const { db, close } = await freshDatabase();
  try {
    const oldKeys = testKeys("old");
    const oldSealer = new Sealer(oldKeys);
    const both = { current: "new", keys: new Map([...oldKeys.keys, ["new", Buffer.alloc(32, 7)]]) };
    const sealer = new Sealer(both);
    await db
      .insertInto("definitions")
      .values({
        id: "d1",
        display_name: "D",
        ownership: "shared",
        configuration: JSON.stringify({
          id: "d1",
          displayName: "D",
          ownership: "shared",
          authentication: { method: "static" },
          apiHosts: ["https://example.com"],
          scopes: [],
          audience: [],
          credentialPlacement: { kind: "bearer" },
          enabled: true,
          privateHosts: false,
        }),
        audience: "[]",
        enabled: true,
        updated_at: new Date(),
        retired_at: null,
      })
      .execute();
    await db
      .insertInto("definition_secrets")
      .values({
        definition_id: "d1",
        field: "clientSecret",
        sealed: JSON.stringify(
          oldSealer.seal("client-secret", definitionSecretRecordId("d1", "clientSecret"), "cs"),
        ),
        set_at: new Date(),
      })
      .execute();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const row = await db
        .insertInto("connections")
        .values({
          definition_id: "d1",
          generation: 1,
          owner_identity_id: null,
          status: "disconnected",
          sealed: null,
          account: null,
          scopes: "[]",
          authorized_at: new Date(),
          credential_expires_at: null,
          disconnected_at: null,
          disconnect_reason: null,
          updated_at: new Date(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids.push(row.id);
    }
    // One live connection sealed with the old key.
    const live = ids[0] as string;
    await db
      .updateTable("connections")
      .set({
        status: "connected",
        sealed: JSON.stringify(oldSealer.seal("credential", live, "tok")),
      })
      .where("id", "=", live)
      .execute();
    return { db, close, sealer, live };
  } catch (error) {
    await close();
    throw error;
  }
}

test("reseal replaces old-key values online and is rerunnable", async () => {
  const { db, close, sealer, live } = await resealFixture();
  try {
    const report = await reseal(db, sealer);
    assert.equal(report.remaining, 0);
    assert.equal(report.resealed, 2);
    const conn = await db
      .selectFrom("connections")
      .select("sealed")
      .where("id", "=", live)
      .executeTakeFirstOrThrow();
    assert.equal(conn.sealed?.keyId, "new");
    assert.equal(sealer.open("credential", live, conn.sealed as never), "tok");
    assert.deepEqual(await reseal(db, sealer), { resealed: 0, remaining: 0 });
  } finally {
    await close();
  }
});

for (const table of ["definition_secrets", "connections"] as const) {
  test(`reseal preserves a concurrent write to ${table}`, async (t) => {
    const { db, close, sealer, live } = await resealFixture();
    t.after(close);
    const secretId = definitionSecretRecordId("d1", "clientSecret");
    const newerSecret = sealer.seal("client-secret", secretId, "new-secret");
    const newerCredential = sealer.seal("credential", live, "new-token");
    const selects = new Set<object>();
    let writes = 0;
    const interleave: KyselyPlugin = {
      transformQuery(args) {
        if (
          args.node.kind === "SelectQueryNode" &&
          JSON.stringify(args.node.from).includes(`"name":"${table}"`)
        )
          selects.add(args.queryId);
        return args.node;
      },
      async transformResult(args) {
        if (selects.has(args.queryId) && args.result.rows.length && writes === 0) {
          // Commit the ordinary writer after reseal selected the old value, before replacement.
          writes++;
          if (table === "definition_secrets")
            await db
              .updateTable("definition_secrets")
              .set({ sealed: JSON.stringify(newerSecret) })
              .where("definition_id", "=", "d1")
              .where("field", "=", "clientSecret")
              .executeTakeFirstOrThrow();
          else
            await db
              .updateTable("connections")
              .set({ sealed: JSON.stringify(newerCredential) })
              .where("id", "=", live)
              .executeTakeFirstOrThrow();
        }
        return args.result;
      },
    };
    assert.deepEqual(await reseal(db.withPlugin(interleave), sealer), {
      resealed: 1,
      remaining: 0,
    });
    assert.equal(writes, 1, "the newer write committed between selection and replacement");
    const secret = await db
      .selectFrom("definition_secrets")
      .select("sealed")
      .where("definition_id", "=", "d1")
      .where("field", "=", "clientSecret")
      .executeTakeFirstOrThrow();
    const connection = await db
      .selectFrom("connections")
      .select("sealed")
      .where("id", "=", live)
      .executeTakeFirstOrThrow();
    assert.equal(
      sealer.open("client-secret", secretId, secret.sealed),
      table === "definition_secrets" ? "new-secret" : "cs",
    );
    assert.equal(
      sealer.open("credential", live, connection.sealed as never),
      table === "connections" ? "new-token" : "tok",
    );
    if (table === "definition_secrets") assert.deepEqual(secret.sealed, newerSecret);
    else assert.deepEqual(connection.sealed, newerCredential);
    assert.deepEqual(await reseal(db, sealer), { resealed: 0, remaining: 0 });
  });
}
