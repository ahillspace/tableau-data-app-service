import assert from "node:assert/strict";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import { normalizeCredential } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { publicDefinition, validateDefinition } from "../src/connections/validation.ts";
import { signingKey } from "./support/intake-providers.ts";

function definition(id: string): ConnectionDefinition {
  return {
    ...templates.find((entry) => entry.id === id)!.definition,
    id: "key-id",
    audience: [],
    generation: 1,
    version: 1,
    secretGeneration: 0,
    retired: false,
  } as ConnectionDefinition;
}

test("required key ID import mappings must select an ID while optional Google IDs may be absent", () => {
  const apple = definition("app-store-connect");
  apple.credentialImport = { format: "json", fields: { privateKey: ["key"], issuer: ["issuer"] } };
  assert.deepEqual(validateDefinition(publicDefinition(apple), { siteIds: new Set() }).errors, [
    { path: "credentialImport.fields.keyId", rule: "required" },
  ]);
  apple.credentialImport.fields.keyId = ["keyId"];
  assert.deepEqual(validateDefinition(publicDefinition(apple), { siteIds: new Set() }).errors, []);
  const google = definition("google-service-account");
  const key = signingKey();
  const input = normalizeCredential(google, {
    kind: "import",
    value: JSON.stringify({
      private_key: key.privateKey,
      client_email: "synthetic@example.invalid",
      token_uri: "https://oauth2.googleapis.com/token",
    }),
  });
  assert.equal(input.kind, "jwt");
  assert.equal("keyId" in input ? input.keyId : undefined, undefined);
});
