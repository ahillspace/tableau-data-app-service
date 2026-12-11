import assert from "node:assert/strict";
import { test } from "node:test";
import { storageConfiguration } from "../src/storage/config.ts";

const core = "postgresql://core-user:core-secret@DB.Example.com./app%20db";
const storage = (url: string, coreUrl = core) =>
  storageConfiguration({ STORAGE_DATABASE_URL: url }, coreUrl);

test("Storage database identity ignores credentials and normalizes host, port and name", () => {
  const same = storage("postgres://other-user:other-secret@db.example.com:5432/app%20db");
  assert.ok(same && "reason" in same);
  assert.match(same.reason, /dedicated Storage database/);

  const explicitPort = storage("postgresql://u:p@db.example.com:5432/app%20db");
  assert.ok(explicitPort && "reason" in explicitPort);
  assert.match(explicitPort.reason, /dedicated Storage database/);

  const encodedName = storage("postgresql://u:p@db.example.com/app%20db");
  assert.ok(encodedName && "reason" in encodedName);
  assert.match(encodedName.reason, /dedicated Storage database/);
});

test("Storage database identity permits distinct servers or ports with identical names", () => {
  const otherHost = storage("postgresql://u:p@storage.example.com/app%20db");
  assert.ok(otherHost && "url" in otherHost);

  const otherPort = storage("postgresql://u:p@db.example.com:5433/app%20db");
  assert.ok(otherPort && "url" in otherPort);

  const otherName = storage("postgresql://u:p@db.example.com/app%20db%20two");
  assert.ok(otherName && "url" in otherName);
});

test("Storage URL keeps its no-query contract", () => {
  const rejected = storage("postgresql://u:p@db.example.com:5432/app%20db?port=5433");
  assert.ok(rejected && "reason" in rejected);
  assert.match(rejected.reason, /dedicated PostgreSQL database/);
});

test("Storage database identity uses the core driver's effective query port and host", () => {
  const sameName = "postgresql://u:p@db.example.com:5432/app%20db";
  const base = "postgresql://core-user:core-secret@DB.Example.com.:5432/app%20db";

  const sameCorePort = storage(sameName, `${base}?port=5432`);
  assert.ok(sameCorePort && "reason" in sameCorePort);
  assert.match(sameCorePort.reason, /dedicated Storage database/);

  const distinctCorePort = storage(sameName, `${base}?port=5433`);
  assert.ok(distinctCorePort && "url" in distinctCorePort);

  const emptyCorePort = storage(sameName, `${base}?port=`);
  assert.ok(emptyCorePort && "reason" in emptyCorePort);
  assert.match(emptyCorePort.reason, /dedicated Storage database/);

  const sameCoreHost = storage(sameName, `${base}?host=DB.Example.com.`);
  assert.ok(sameCoreHost && "reason" in sameCoreHost);
  assert.match(sameCoreHost.reason, /dedicated Storage database/);

  const distinctCoreHost = storage(sameName, `${base}?host=storage.example.com`);
  assert.ok(distinctCoreHost && "url" in distinctCoreHost);
});

test("Storage TLS server name is validated without echoing values", () => {
  const url = "postgresql://u:p@storage.example.com/storage";
  const configured = (env: Record<string, string>) =>
    storageConfiguration({ STORAGE_DATABASE_URL: url, ...env }, core);

  const defaults = configured({});
  assert.ok(defaults && "url" in defaults);
  assert.equal(defaults.tls.serverName, undefined);
  assert.equal(defaults.tls.ca, undefined);

  const named = configured({ STORAGE_DATABASE_TLS_SERVER_NAME: "db.internal.example" });
  assert.ok(named && "url" in named);
  assert.equal(named.tls.serverName, "db.internal.example");

  const badName = configured({ STORAGE_DATABASE_TLS_SERVER_NAME: "https://bad name" });
  assert.ok(badName && "reason" in badName);
  assert.match(badName.reason, /STORAGE_DATABASE_TLS_SERVER_NAME/);
  assert.doesNotMatch(badName.reason, /bad name/);

  const partial = storageConfiguration(
    { STORAGE_DATABASE_TLS_SERVER_NAME: "db.internal.example" },
    core,
  );
  assert.ok(partial && "reason" in partial);
});

test("Storage role provisioning defaults to create and accepts only create or supplied", () => {
  const url = "postgresql://u:p@storage.example.com/storage";
  const configured = (value?: string) =>
    storageConfiguration(
      {
        STORAGE_DATABASE_URL: url,
        ...(value === undefined ? {} : { STORAGE_ROLE_PROVISIONING: value }),
      },
      core,
    );

  for (const [value, expected] of [
    [undefined, "create"],
    ["", "create"],
    ["create", "create"],
    ["supplied", "supplied"],
  ] as const) {
    const result = configured(value);
    assert.ok(result && "url" in result);
    assert.equal(result.provisioning, expected);
  }
  for (const value of ["Supplied", "operator", "supplied "]) {
    const result = configured(value);
    assert.ok(result && "reason" in result);
    assert.equal(result.reason, "STORAGE_ROLE_PROVISIONING must be create or supplied");
  }
});

test("Heroku automation needs a complete opt-in and never falls back to manual supply", () => {
  const manual = {
    STORAGE_DATABASE_URL: "postgresql://u:p@storage.example.com/storage",
    STORAGE_ROLE_PROVISIONING: "supplied",
  };
  const settings = {
    ...manual,
    STORAGE_HOST_AUTOMATION: "heroku",
    STORAGE_HEROKU_APP_ID: "11111111-1111-4111-8111-1111111111AC",
    STORAGE_HEROKU_ADDON_ID: "22222222-2222-4222-8222-2222222222AB",
    STORAGE_HEROKU_TOKEN: "installation-secret",
  };
  const supplied = storageConfiguration(manual, core);
  assert.ok(supplied && "url" in supplied && !supplied.automation);
  const automated = storageConfiguration(settings, core);
  assert.ok(automated && "url" in automated);
  assert.deepEqual(automated.automation, {
    appId: settings.STORAGE_HEROKU_APP_ID.toLowerCase(),
    addonId: settings.STORAGE_HEROKU_ADDON_ID.toLowerCase(),
    token: settings.STORAGE_HEROKU_TOKEN,
  });
  for (const override of [
    ...Object.keys(settings).map((key) => ({ [key]: undefined })),
    { STORAGE_ROLE_PROVISIONING: "create" },
    { STORAGE_HOST_AUTOMATION: "" },
    { STORAGE_HOST_AUTOMATION: "other" },
    { STORAGE_HEROKU_APP_ID: "app-name" },
    { STORAGE_HEROKU_ADDON_ID: "DATABASE" },
    { STORAGE_HEROKU_TOKEN: "installation-secret\n" },
  ]) {
    const rejected = storageConfiguration({ ...settings, ...override }, core);
    assert.ok(rejected && "reason" in rejected);
    assert.doesNotMatch(rejected.reason, /installation-secret/);
  }
});
