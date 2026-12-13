import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { collibraProvider as provider } from "../src/extensions/collibra/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const ids = {
  asset: "00000000-0000-4000-8000-000000000001",
  type: "00000000-0000-0000-0000-000000011034",
  domain: "00000000-0000-4000-8000-000000000003",
  community: "00000000-0000-4000-8000-000000000004",
  relation: "00000000-0000-4000-8000-000000000005",
};
const options = {
  apiBase: "https://catalog.example.invalid/rest/2.0",
  communityId: ids.community,
  domainId: ids.domain,
  assetTypeIds: [ids.type],
  relationTypeId: ids.relation,
};
const asset = {
  id: ids.asset,
  name: "Revenue",
  displayName: "Revenue",
  domain: { id: ids.domain, name: "Finance" },
  type: { id: ids.type, name: "Business Term" },
  attributes: [{ value: "omit-this" }],
  createdBy: "omit-this",
};
const paged = (results: unknown[]) => ({ results, offset: 0, limit: 25, total: results.length });
async function call(
  n: number,
  bodies: unknown[],
  input: unknown = provider.operations[n]!.example,
  status = 200,
) {
  const op = provider.operations[n]!;
  const requests: ProviderRequest[] = [];
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [],
          body: Readable.from([JSON.stringify(bodies[requests.length - 1])]),
        };
      },
    },
  });
  return { requests, output: op.output.parse(out) as Record<string, unknown> };
}
test("Collibra Basic template/discovery and fixed scope wire filters project metadata only, including non-RFC built-in type IDs", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/collibra.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.credentialPlacement.kind, "basic");
  const domains = await call(0, [
    paged([
      { id: ids.domain, name: "Finance", type: { id: ids.type }, community: { id: ids.community } },
    ]),
  ]);
  assert.ok(domains.requests[0]!.path.includes("communityId=" + ids.community));
  const p = await call(1, [{ ...paged([asset]), total: 26 }], {
    offset: 0,
    limit: 25,
    name: "Revenue",
    nameMatchMode: "EXACT",
  });
  const q = new URL(p.requests[0]!.path, options.apiBase).searchParams;
  assert.equal(q.get("domainId"), ids.domain);
  assert.deepEqual(q.getAll("typeIds"), [ids.type]);
  assert.equal(q.get("typeInheritance"), "false");
  assert.equal(q.get("sortField"), "ID");
  assert.equal(p.output.nextOffset, 25);
  const unknown = await call(1, [{ ...paged([asset]), limit: 1, total: -1 }], {
    offset: 0,
    limit: 1,
  });
  assert.equal(unknown.output.hasMorePossible, true);
  assert.equal(unknown.output.total, -1);

  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  assert.equal((await call(2, [asset])).output.id, ids.asset);
  assert.equal(
    (
      await call(3, [{ id: ids.type, name: "Business Term", publicId: "BusinessTerm" }], {
        assetTypeId: ids.type,
      })
    ).output.publicId,
    "BusinessTerm",
  );
});
test("Collibra one-hop relation IDs preflight existing asset and do not expose neighbor labels", async () => {
  const edge = {
    id: ids.relation,
    source: { id: ids.asset, name: "omit-this" },
    target: { id: ids.domain, name: "omit-this" },
    type: { id: ids.relation },
  };
  const p = await call(4, [asset, paged([edge])]);
  assert.equal(p.requests.length, 2);
  assert.equal(p.requests[0]!.path, "/assets/" + ids.asset);
  assert.ok(p.requests[1]!.path.includes("sourceId=" + ids.asset));
  assert.ok(p.requests[1]!.path.includes("relationTypeId=" + ids.relation));
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
});
test("Collibra wrong domain/type/community/page/edge and HTTP errors fail explicitly", async () => {
  await assert.rejects(call(2, [{ ...asset, domain: { id: ids.community } }]), {
    code: "collibra-scope-mismatch",
  });
  await assert.rejects(
    call(0, [
      paged([
        { id: ids.domain, name: "Finance", type: { id: ids.type }, community: { id: ids.domain } },
      ]),
    ]),
    { code: "collibra-scope-mismatch" },
  );
  await assert.rejects(call(1, [{ ...paged([asset]), offset: 1 }]), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(3, [], { assetTypeId: ids.asset }), { code: "invalid-input" });
  await assert.rejects(call(0, [{}], undefined, 429), { code: "provider-rate-limited" });
  await assert.rejects(call(0, [{}], undefined, 401), { code: "provider-http-error" });
});

test("Collibra relation bindings require their relation type before advertising readiness", () => {
  const registry = new Extensions({ providerPackages: [provider] });
  const template = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/collibra.json", import.meta.url), "utf8"),
  );
  const definition = {
    ...definitionTemplateSchema.parse(template.definition),
    id: "catalog",
    version: 1,
    generation: 1,
  } as ConnectionDefinition;
  const { relationTypeId, ...incomplete } = options;
  assert.ok(relationTypeId);
  for (const operation of provider.operations) {
    const binding = { contractMajor: 1, enabled: true, options: incomplete };
    const candidate = { ...definition, operations: { [operation.name]: binding } };
    const validation = registry.validateBindings(candidate);
    const resolved = registry.resolve(operation.name, binding, candidate);
    if (operation.name === "collibra.relations.list") {
      assert.ok(
        validation.errors.some(
          (error) => error.path === `operations.${operation.name}.options.relationTypeId`,
        ),
      );
      assert.equal(resolved.ready, false);
      if (!resolved.ready) assert.equal(resolved.reason, "operation-options-invalid");
      assert.deepEqual(registry.validateBindings(candidate, candidate.operations).errors, []);
      assert.deepEqual(
        registry.validateBindings(
          { ...candidate, operations: { [operation.name]: { ...binding, enabled: false } } },
          candidate.operations,
        ).errors,
        [],
      );
    } else {
      assert.deepEqual(validation.errors, []);
      assert.equal(resolved.ready, true);
    }
    const repaired = { ...binding, options };
    assert.deepEqual(
      registry.validateBindings(
        { ...definition, operations: { [operation.name]: repaired } },
        candidate.operations,
      ).errors,
      [],
    );
    assert.equal(registry.resolve(operation.name, repaired, definition).ready, true);
  }
  const contract = registry.operationContract("collibra", "collibra.relations.list")!;
  assert.ok((contract.options.required as string[]).includes("relationTypeId"));
});
