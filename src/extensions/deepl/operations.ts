import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  apiOrigin: z.enum(["https://api.deepl.com", "https://api-free.deepl.com"]),
});
const empty = z.strictObject({});
const language = z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/);
const input = z.strictObject({
  text: z.array(z.string().min(1)).min(1).max(50),
  targetLanguage: language,
  sourceLanguage: language.optional(),
  context: z.string().optional(),
  formality: z.enum(["default", "more", "less", "prefer_more", "prefer_less"]).optional(),
  preserveFormatting: z.boolean().optional(),
});
function body(i: z.output<typeof input>) {
  return {
    text: i.text,
    target_lang: i.targetLanguage,
    ...(i.sourceLanguage === undefined ? {} : { source_lang: i.sourceLanguage }),
    ...(i.context === undefined ? {} : { context: i.context }),
    ...(i.formality === undefined ? {} : { formality: i.formality }),
    ...(i.preserveFormatting === undefined ? {} : { preserve_formatting: i.preserveFormatting }),
    show_billed_characters: true,
  };
}
function operation<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  path: string;
  body?(i: z.output<I>): unknown;
  check?(v: z.output<O>, i: z.output<I>): boolean;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true },
    options,
    input: c.input,
    output: c.output,
    example: c.example,
    errors: [
      "invalid-request",
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const requestBody = c.body ? JSON.stringify(c.body(context.input)) : undefined;
      if (requestBody !== undefined && Buffer.byteLength(requestBody, "utf8") > 128 * 1024)
        throw new ServiceError(
          400,
          "invalid-request",
          "DeepL translation request exceeds 128 KiB",
          { upstream: "not-sent" },
        );
      const value = await readProviderJson(
        await context.upstream.request({
          host: context.options.apiOrigin,
          path: c.path,
          method: requestBody === undefined ? "GET" : "POST",
          headers: [
            ["accept", "application/json"],
            ...(requestBody === undefined
              ? []
              : [["content-type", "application/json"] as [string, string]]),
          ],
          ...(requestBody === undefined ? {} : { body: requestBody }),
        }),
      );
      const result = c.output.safeParse(value);
      if (!result.success || (c.check && !c.check(result.data, context.input)))
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "DeepL returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return result.data as z.input<O>;
    },
  });
}
export const deeplProvider: ProviderPackage = {
  id: "deepl",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "deepl.languages.list",
      description:
        "Discover stable text translation languages and feature availability through the current v3 API.",
      input: empty,
      output: z.array(
        z.object({
          lang: z.string(),
          name: z.string(),
          usable_as_source: z.boolean(),
          usable_as_target: z.boolean(),
          status: z.string(),
          features: z.record(z.string(), z.object({ status: z.string() })),
        }),
      ),
      example: {},
      path: "/v3/languages?resource=translate_text",
    }),
    operation({
      name: "deepl.usage.get",
      description: "Read near-real-time current billing-period usage and account/key limits.",
      input: empty,
      output: z
        .object({
          character_count: z.number().nonnegative(),
          character_limit: z.number().nonnegative(),
          api_key_character_count: z.number().nonnegative().optional(),
          api_key_character_limit: z.number().nonnegative().optional(),
          products: z.array(z.record(z.string(), z.json())).optional(),
        })
        .catchall(z.json()),
      example: {},
      path: "/v2/usage",
    }),
    operation({
      name: "deepl.text.translate",
      description:
        "Translate one bounded ordered plain-text batch with detected languages and billed character counts.",
      input,
      output: z.object({
        translations: z
          .array(
            z.object({
              detected_source_language: z.string(),
              text: z.string(),
              billed_characters: z.int().nonnegative().optional(),
              model_type_used: z.string().optional(),
            }),
          )
          .min(1),
      }),
      example: { text: ["Revenue increased."], targetLanguage: "DE" },
      path: "/v2/translate",
      body,
      check: (v, i) => v.translations.length === i.text.length,
    }),
  ],
};
