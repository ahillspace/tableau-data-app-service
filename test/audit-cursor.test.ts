import assert from "node:assert/strict";
import { test } from "node:test";
import { listAudit } from "../src/persistence/audit.ts";
import type { Db } from "../src/persistence/database.ts";

test("audit cursors reject values outside PostgreSQL bigint before execution", async () => {
  let cursor: unknown;
  const query = {
    selectAll() {
      return this;
    },
    orderBy() {
      return this;
    },
    limit() {
      return this;
    },
    where(_column: string, _operator: string, value: unknown) {
      cursor = value;
      return this;
    },
    async execute() {
      return [];
    },
  };
  const db = { selectFrom: () => query } as unknown as Db;
  for (const before of ["9223372036854775808", "9999999999999999999", "invalid"])
    await assert.rejects(listAudit(db, { before }), { code: "invalid-request" });
  await listAudit(db, { before: "9223372036854775807" });
  assert.equal(cursor, "9223372036854775807");
});
