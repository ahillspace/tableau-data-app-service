import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { assertStorageReady, installStorage } from "../src/storage/install.ts";
import { identifier, storagePool } from "../src/storage/postgres.ts";
import { caCert, freshDatabaseUrl } from "./support/db.ts";

test("Storage initialization and readiness enforce the host schema boundary in both modes", async (t) => {
  const url = new URL(await freshDatabaseUrl());
  const admin = storagePool(url.href, { ca: caCert() }, 1);
  const owner = `owner_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create role ${identifier(owner)} login createrole;
    alter database ${identifier(url.pathname.slice(1))} owner to ${identifier(owner)}`);
  url.username = owner;
  const control = storagePool(url.href, { ca: caCert() }, 1);
  t.after(async () => {
    await Promise.all([control.end(), admin.end()]);
  });

  await admin.query("create schema host_tools");
  await assert.rejects(installStorage(control), /fresh dedicated database/);
  await admin.query("drop schema host_tools");
  await admin.query("create extension pg_stat_statements schema public");
  await assert.rejects(installStorage(control), /extensions/);
  await admin.query(`create schema host_tools;
    grant create on schema host_tools to public;
    alter role ${identifier(owner)} nocreaterole`);
  await assert.rejects(installStorage(control, "supplied"), /privileges/);
  assert.equal(
    (await admin.query("select to_regnamespace('storage_control') as installed")).rows[0].installed,
    null,
  );

  await admin.query("revoke all on schema host_tools from public");
  await installStorage(control, "supplied");
  await admin.query("grant usage on schema host_tools to public");
  await assert.rejects(assertStorageReady(control, "supplied"), /privileges/);
  await admin.query("revoke all on schema host_tools from public");
  await assertStorageReady(control, "supplied");

  // An extension's target schema alone cannot vouch for a member in a service schema.
  await admin.query("create table tdas.monitor_fixture (id integer)");
  await admin.query("alter extension pg_stat_statements add table tdas.monitor_fixture");
  await assert.rejects(assertStorageReady(control, "supplied"), /extensions/);
  await admin.query("alter extension pg_stat_statements drop table tdas.monitor_fixture");
  await admin.query("drop table tdas.monitor_fixture");
  await assertStorageReady(control, "supplied");
});
