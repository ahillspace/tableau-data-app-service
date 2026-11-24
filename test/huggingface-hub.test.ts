import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { huggingfacehubProvider } from "../src/extensions/huggingface-hub/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

async function call(n: number, body: unknown, link?: string, status = 200) {
  const op = huggingfacehubProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(op.example),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return {
          status,
          headers: link ? [["Link", link]] : [],
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  });
  op.output.parse(output);
  return { output, request };
}
test("Hub public template and four metadata-only GET contracts project no card/config/file contents", async () => {
  new Extensions({ providerPackages: [huggingfacehubProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/huggingface-hub.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.authentication.method, "none");
  for (let n = 0; n < 4; n++) {
    const model = n < 2;
    const row = {
      id: model ? "openai-community/gpt2" : "rajpurkar/squad",
      private: false,
      sha: "commit",
      downloads: 42,
      likes: 1,
      tags: ["license:mit"],
      cardData: { text: "omit" },
      config: { auto_map: { x: "execute.py" } },
    };
    const { output, request } = await call(n, n % 2 ? row : [row]);
    assert.equal(request?.host, "https://huggingface.co/api");
    assert.equal(request?.method, "GET");
    assert.ok(!JSON.stringify(output).includes("execute.py"));
    assert.ok(!JSON.stringify(output).includes("omit"));
  }
});
test("Hub Link continuation is bound to same entity/query and retained only as opaque cursor", async () => {
  const q = new URLSearchParams({
    search: "gpt2",
    sort: "downloads",
    direction: "-1",
    limit: "2",
    cursor: "opaque+/==",
  });
  const { output } = await call(
    0,
    [{ id: "openai-community/gpt2", private: false }],
    `<https://huggingface.co/api/models?${q}>; rel="next"`,
  );
  assert.equal((output as { nextCursor: string }).nextCursor, "opaque+/==");
  for (const url of [
    `https://evil.test/api/models?${q}`,
    `https://huggingface.co/api/datasets?${q}`,
    `https://huggingface.co/api/models?${q}&extra=1`,
  ])
    await assert.rejects(call(0, [], `<${url}>; rel="next"`), {
      code: "provider-invalid-response",
    });
});
test("Hub rejects private/wrong identity/path inputs and HTTP429", async () => {
  await assert.rejects(call(1, { id: "openai-community/gpt2", private: true }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(1, { id: "other/model", private: false }), {
    code: "provider-invalid-response",
  });
  assert.throws(() =>
    huggingfacehubProvider.operations[1]!.input.parse({ repositoryId: "../secrets" }),
  );
  await assert.rejects(call(0, [], undefined, 429), { code: "provider-rate-limited" });
});
