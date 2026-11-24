import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { deeplProvider } from "../src/extensions/deepl/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const op = (name: string) => {
  const o = deeplProvider.operations.find((x) => x.name === name);
  assert.ok(o);
  return o;
};
async function invoke(
  name: string,
  input: unknown,
  value: unknown,
  capture?: (r: ProviderRequest) => void,
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: { apiOrigin: "https://api-free.deepl.com" },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(value)]) };
      },
    },
  });
}
test("DeepL Free and Pro keys have separate exact origins and correct authorization prefix", () => {
  new Extensions({ providerPackages: [deeplProvider] });
  for (const id of ["deepl-free", "deepl-pro"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${id}.json`, import.meta.url), "utf8"),
    );
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    const r = { target: "/v2/usage", headers: [] as [string, string][] };
    placeCredential(r, t.definition.credentialPlacement, {
      input: { kind: "token", value: "fixture" },
    });
    assert.deepEqual(r.headers, [["Authorization", "DeepL-Auth-Key fixture"]]);
    assert.deepEqual(t.definition.apiHosts, [
      id === "deepl-free" ? "https://api-free.deepl.com" : "https://api.deepl.com",
    ]);
  }
  assert.equal(
    op("deepl.usage.get").options.safeParse({ apiOrigin: "https://evil.example" }).success,
    false,
  );
});
test("DeepL current discovery and usage reads preserve feature and product usage facts", async () => {
  const requests: ProviderRequest[] = [];
  const lang = [
    {
      lang: "de",
      name: "German",
      usable_as_source: true,
      usable_as_target: true,
      status: "stable",
      features: { formality: { status: "stable" } },
    },
  ];
  assert.deepEqual(await invoke("deepl.languages.list", {}, lang, (r) => requests.push(r)), lang);
  const usage = {
    character_count: 100,
    character_limit: 500000,
    api_key_character_count: 20,
    products: [{ product_type: "translate", character_count: 100 }],
  };
  assert.deepEqual(await invoke("deepl.usage.get", {}, usage, (r) => requests.push(r)), usage);
  assert.deepEqual(
    requests.map((r) => r.path),
    ["/v3/languages?resource=translate_text", "/v2/usage"],
  );
});
test("DeepL translation is ordered JSON POST with requested billing metadata", async () => {
  let r: ProviderRequest | undefined;
  const translations = [
    { detected_source_language: "EN", text: "Hallo", billed_characters: 5 },
    { detected_source_language: "EN", text: "Welt", billed_characters: 5 },
  ];
  assert.deepEqual(
    await invoke(
      "deepl.text.translate",
      {
        text: ["Hello", "World"],
        targetLanguage: "DE",
        context: "A report",
        formality: "prefer_more",
      },
      { translations },
      (x) => {
        r = x;
      },
    ),
    { translations },
  );
  assert.equal(r?.method, "POST");
  assert.equal(r?.host, "https://api-free.deepl.com");
  assert.deepEqual(JSON.parse(String(r?.body)), {
    text: ["Hello", "World"],
    target_lang: "DE",
    context: "A report",
    formality: "prefer_more",
    show_billed_characters: true,
  });
});
test("DeepL UTF8 byte ceiling rejects before upstream and partial batches fail closed", async () => {
  let calls = 0;
  await assert.rejects(
    invoke(
      "deepl.text.translate",
      { text: ["深".repeat(45000)], targetLanguage: "DE" },
      {},
      () => calls++,
    ),
    { code: "invalid-request" },
  );
  assert.equal(calls, 0);
  await assert.rejects(
    invoke(
      "deepl.text.translate",
      { text: ["one", "two"], targetLanguage: "DE" },
      { translations: [{ detected_source_language: "EN", text: "eins" }] },
    ),
    { code: "provider-invalid-response" },
  );
});
test("DeepL quota/HTTP429 errors are not retried or returned as translations", async () => {
  for (const status of [456, 429]) {
    let calls = 0;
    await assert.rejects(
      invoke("deepl.usage.get", {}, { message: "private" }, () => calls++, status),
      { code: status === 429 ? "provider-rate-limited" : "provider-http-error" },
    );
    assert.equal(calls, 1);
  }
});
