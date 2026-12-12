import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { ServiceError } from "../src/platform/errors.ts";
import { onScopedConnection } from "../src/storage/postgres.ts";

const serverError = (code: string) =>
  Object.assign(new pg.DatabaseError("synthetic database diagnostic", 0, "error"), { code });

async function commitFailure(error: unknown, migrating = true, readOnly = false) {
  const commands: string[] = [];
  let released: boolean | undefined;
  const client = {
    async query(text: string) {
      commands.push(text);
      if (text === "commit") throw error;
      return { rows: [{ active: true }], command: "SELECT" };
    },
    release(destroy: boolean) {
      released = destroy;
    },
  } as unknown as pg.PoolClient;
  const pool = { connect: async () => client } as unknown as pg.Pool;
  const result = await onScopedConnection(
    pool,
    "fixture_workspace",
    readOnly,
    "fixture_actor",
    async () => "must not return success",
    undefined,
    migrating,
  ).then(
    () => assert.fail("A failed commit must not return success"),
    (failure: unknown) => failure,
  );
  assert.deepEqual(commands.slice(-3), ["commit", "rollback", "discard all"]);
  assert.equal(released, false);
  return result;
}

test("migration commit retains confirmed SQL diagnostics", async (t) => {
  for (const code of ["23503", "23505"]) {
    await t.test(code, async () => {
      const error = await commitFailure(serverError(code));
      assert.ok(error instanceof ServiceError);
      assert.equal(error.status, 422);
      assert.equal(error.code, "storage-sql-rejected");
      assert.deepEqual(error.fields, [{ path: "sql", rule: `sqlState:${code}` }]);
    });
  }
});

test("migration commit retains SQL timeout diagnostics", async () => {
  for (const code of ["55P03", "57014"]) {
    const error = await commitFailure(serverError(code));
    assert.ok(error instanceof ServiceError);
    assert.equal(error.status, 503);
    assert.equal(error.code, "storage-sql-timeout");
    assert.deepEqual(error.fields, [{ path: "sql", rule: `sqlState:${code}` }]);
  }
});

test("migration commit preserves availability and retryable failures for the route's 503 handler", async (t) => {
  for (const code of ["57P01", "53100", "40001", "40P01", "22012", "42P01", "P0001"]) {
    await t.test(code, async () => {
      const error = serverError(code);
      assert.equal(await commitFailure(error), error);
    });
  }
});

test("migration commit marks lost acknowledgments as unknown", async (t) => {
  for (const error of [
    serverError("08006"),
    serverError("40003"),
    Object.assign(new Error("synthetic broken pipe"), { code: "EPIPE" }),
    Object.assign(new Error("synthetic client failure"), { code: "23503" }),
    new Error("synthetic connection ended"),
  ]) {
    await t.test(String((error as { code?: string }).code ?? "no code"), async () => {
      const failure = await commitFailure(error);
      assert.ok(failure instanceof ServiceError);
      assert.equal(failure.status, 503);
      assert.equal(failure.code, "storage-commit-unknown");
    });
  }
});

test("commit preserves existing service errors and non-migration behavior", async () => {
  const serviceError = new ServiceError(409, "storage-conflict", "Synthetic conflict");
  assert.equal(await commitFailure(serviceError), serviceError);
  const sqlError = serverError("23503");
  assert.equal(await commitFailure(sqlError, false), sqlError);
  assert.equal(await commitFailure(sqlError, false, true), sqlError);
  assert.equal(await commitFailure(sqlError, true, true), sqlError);
  const clientError = Object.assign(new Error("synthetic broken pipe"), { code: "EPIPE" });
  assert.equal(await commitFailure(clientError, false), clientError);
});
