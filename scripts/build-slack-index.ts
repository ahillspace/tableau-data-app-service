import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const familyPurposes: Record<string, string> = {
  chat: "Manage Slack messages and their presentation",
  conversations: "Manage conversations, membership and message history",
  users: "Read or manage Slack user identities and profiles",
  files: "Manage Slack files and external file references",
  canvases: "Create, revise and share canvas documents",
  slackLists: "Manage structured Lists and their records",
  search: "Find Slack content visible to the connected identity",
  reactions: "Read or manage emoji reactions",
  views: "Manage app surfaces within Slack",
  entity: "Respond to Work Object presentation and comment flows",
};

export const sitemapUrl = "https://docs.slack.dev/llms-sitemap.md";
export function inventory(sitemap: string) {
  return [
    ...new Set(
      sitemap.match(/https:\/\/docs\.slack\.dev\/reference\/(?:methods|events)\/[^\s]+\.md/g) ?? [],
    ),
  ].sort();
}
/** Linked platform schemas and deployment guides never become callable methods. */
export function referenceGroups(sitemap: string) {
  const urls = [...new Set(sitemap.match(/https:\/\/docs\.slack\.dev\/[^\s]+\.md/g) ?? [])].sort();
  const groups: { id: string; kind: string; matches: (path: string) => boolean }[] = [
    {
      id: "scopes",
      kind: "authorization-reference",
      matches: (p) => p.startsWith("/reference/scopes/"),
    },
    {
      id: "block-kit",
      kind: "input-schema",
      matches: (p) => /^\/(reference\/)?block-kit(?:\/|\.)/.test(p),
    },
    {
      id: "interaction-payloads",
      kind: "interaction-reference",
      matches: (p) =>
        /^\/reference\/interaction-payloads(?:\/|\.)/.test(p) || p.startsWith("/interactivity"),
    },
    {
      id: "views-and-surfaces",
      kind: "input-schema",
      matches: (p) => /^\/reference\/views(?:\/|\.)/.test(p) || p.startsWith("/surfaces"),
    },
    {
      id: "app-manifest",
      kind: "configuration-reference",
      matches: (p) => p.startsWith("/app-manifests") || p === "/reference/app-manifest.md",
    },
    {
      id: "workflow-runtime",
      kind: "external-runtime",
      matches: (p) =>
        p === "/tools/deno-slack-sdk.md" ||
        p.startsWith("/tools/deno-slack-sdk/guides/") ||
        (/^\/workflows(?:\/|\.)/.test(p) && !p.includes("workflow-steps")),
    },
    {
      id: "workflow-steps",
      kind: "external-runtime",
      matches: (p) =>
        p === "/workflows/workflow-steps.md" || p.endsWith("/legacy/steps-from-apps.md"),
    },
    {
      id: "slack-connect",
      kind: "reference",
      matches: (p) =>
        p.includes("/slack-connect") || p.includes("/using-slack-connect-api-methods"),
    },
    {
      id: "incoming-webhooks",
      kind: "external-authority",
      matches: (p) => p === "/messaging/sending-messages-using-incoming-webhooks.md",
    },
    { id: "govslack", kind: "deployment-reference", matches: (p) => p === "/govslack.md" },
    {
      id: "enterprise-search",
      kind: "reference",
      matches: (p) =>
        p.startsWith("/enterprise-search") || p === "/apis/web-api/real-time-search-api.md",
    },
    {
      id: "oauth-and-identity",
      kind: "authorization-reference",
      matches: (p) => p.startsWith("/authentication") && !p.includes("verifying-requests"),
    },
    {
      id: "calls",
      kind: "reference",
      matches: (p) => p === "/apis/web-api/using-the-calls-api.md",
    },
    {
      id: "signed-events",
      kind: "external-receiver",
      matches: (p) =>
        p === "/authentication/verifying-requests-from-slack.md" ||
        p === "/apis/events-api.md" ||
        p === "/apis/events-api/using-http-request-urls.md",
    },
    {
      id: "socket-mode",
      kind: "external-receiver",
      matches: (p) =>
        p === "/apis/events-api/using-socket-mode.md" ||
        p === "/apis/events-api/comparing-http-socket-mode.md",
    },
  ];
  return groups.map(({ id, kind, matches }) => ({
    id,
    kind,
    entries: urls
      .filter((url) => matches(new URL(url).pathname))
      .map((url) => ({
        name: new URL(url).pathname.slice(1).replace(/\.md$/, ""),
        docsUrl: url.replace(/\.md$/, ""),
      })),
  }));
}

function field(front: string, name: string) {
  return front.match(new RegExp(`^${name}: "([^"]*)"$`, "m"))?.[1];
}
export function parsePage(url: string, markdown: string) {
  const front = markdown.match(/^---\n([\s\S]*?)\n---/)?.[1];
  if (!front) throw new Error(`Missing frontmatter: ${url}`);
  const docsUrl = field(front, "url");
  if (!docsUrl) throw new Error(`Missing canonical URL: ${url}`);
  // Error catalogs mention deprecated endpoints even on active methods.
  // Only identity metadata, the introductory notice and Facts description describe this method's status.
  const introduction = markdown.split("## Facts")[0] ?? "";
  const description = markdown.match(/\*\*Description\*\*([^\n]*)/)?.[1] ?? "";
  const deprecated = /\bdeprecated\b/i.test(`${front}\n${introduction}\n${description}`);
  if (url.includes("/methods/")) {
    const name = field(front, "method_name");
    const httpMethod =
      field(front, "http_method") ??
      markdown.match(/\n(GET|POST|PUT|DELETE|PATCH) https:\/\/slack\.com\/api\//)?.[1] ??
      null;
    if (!name) throw new Error(`Missing method identity: ${url}`);
    const scopes: Record<string, string[]> = {};
    const scopeBlock = front.split("\nscopes:\n")[1] ?? "";
    for (const match of scopeBlock.matchAll(/^  ([\w]+): (\[[^\n]*\])/gm))
      scopes[match[1]!] = JSON.parse(match[2]!);
    const argsSection = markdown.match(/## Arguments[^\n]*\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? "";
    const matches = [
      ...argsSection.matchAll(/^\*\*`([^`]+)`\*\*(?:`([^`]+)`)?(Required|Optional)/gm),
    ];
    const args = matches.map((m, i) => {
      const description = argsSection.slice(
        m.index! + m[0].length,
        matches[i + 1]?.index ?? argsSection.length,
      );
      return {
        name: m[1]!,
        type: m[2] ?? null,
        required: m[3] === "Required",
        ...(/comma[- ]separated/i.test(description)
          ? { encoding: "comma-separated" as const }
          : {}),
      };
    });
    if (new Set(args.map((a) => a.name)).size !== args.length)
      throw new Error(`Duplicate arguments: ${name}`);
    const contentBlock =
      markdown.match(/\*\*Content types\*\*([\s\S]*?)(?=\n\*\*|\n## |$)/)?.[1] ?? "";
    const contentTypes = [...contentBlock.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    return {
      kind: "method" as const,
      value: {
        name,
        httpMethod,
        docsUrl,
        // Scope arrays preserve Slack's token-specific documentation, not an all-required grant policy.
        scopes,
        rateLimitTier: field(front, "rate_limit") ?? null,
        ...(familyPurposes[name.split(".")[0]!]
          ? { purpose: familyPurposes[name.split(".")[0]!]! }
          : {}),
        arguments: args,
        contentTypes,
        deprecated,
      },
    };
  }
  const relative = new URL(url).pathname.replace("/reference/events/", "").replace(/\.md$/, "");
  const segments = relative.split("/");
  const name = segments.join(".");
  const scopeBlock =
    markdown.match(/\*\*Required Scopes\*\*([\s\S]*?)(?=\n\*\*|\n## |$)/)?.[1] ?? "";
  const scopes = [...new Set([...scopeBlock.matchAll(/\[`([^`]+)`\]/g)].map((m) => m[1]!))];
  const modeBlock =
    markdown.match(/\*\*Compatible APIs\*\*([\s\S]*?)(?=\n\*\*|\n## |$)/)?.[1] ?? "";
  const modes = [...modeBlock.matchAll(/\[`([^`]+)`\]/g)].map((m) => m[1]!);
  return {
    kind: "event" as const,
    value: {
      name,
      type: segments[0]!.startsWith("message.") ? "message" : segments[0]!,
      ...(segments.length > 1 ? { subtype: segments.slice(1).join(".") } : {}),
      docsUrl,
      scopes,
      modes,
      deprecated: deprecated || /exclusive to the now defunct/.test(markdown),
    },
  };
}
export async function build() {
  const cache = process.env.SLACK_DOCS_CACHE ?? join(tmpdir(), "tdas-slack-docs");
  await mkdir(cache, { recursive: true });
  async function load(url: string) {
    const path = join(cache, createHash("sha256").update(url).digest("hex") + ".md");
    if (!process.argv.includes("--refresh")) {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`${response.status}: ${url}`);
    const body = await response.text();
    await writeFile(path, body);
    return body;
  }
  const sitemap = await load(sitemapUrl);
  const urls = inventory(sitemap);
  if (
    !urls.some((url) => url.includes("/methods/")) ||
    !urls.some((url) => url.includes("/events/"))
  )
    throw new Error("Empty Slack reference inventory");
  const pages = new Map<string, ReturnType<typeof parsePage>>();
  let cursor = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (cursor < urls.length) {
        const url = urls[cursor++]!;
        pages.set(url, parsePage(url, await load(url)));
      }
    }),
  );
  const ordered = urls.map((url) => pages.get(url)!);
  const methods = ordered.flatMap((p) => (p.kind === "method" ? [p.value] : []));
  const events = ordered.flatMap((p) => (p.kind === "event" ? [p.value] : []));
  for (const group of [methods, events])
    if (new Set(group.map((p) => p.name)).size !== group.length)
      throw new Error("Duplicate canonical identity");
  if (process.argv.includes("--audit-sources")) {
    const xml = await load("https://docs.slack.dev/sitemap.xml");
    const sdk = await load(
      "https://raw.githubusercontent.com/slackapi/node-slack-sdk/main/packages/web-api/src/methods.ts",
    );
    const xmlUrls = new Set(
      [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
        .map((m) => m[1]!.replace(/\/$/, ""))
        .filter((url) => /\/reference\/(methods|events)\//.test(url)),
    );
    const indexedUrls = new Set(
      [...methods, ...events].map((entry) => entry.docsUrl.replace(/\/$/, "")),
    );
    const sdkMethods = new Set([...sdk.matchAll(/\bthis,\s*'([^']+)'/g)].map((m) => m[1]!));
    if (!xmlUrls.size || !sdkMethods.size) throw new Error("Empty external drift inventory");
    const methodNames = new Set(methods.map((entry) => entry.name));
    console.log(
      JSON.stringify(
        {
          xmlOnly: [...xmlUrls].filter((url) => !indexedUrls.has(url)).sort(),
          markdownOnly: [...indexedUrls].filter((url) => !xmlUrls.has(url)).sort(),
          sdkOnly: [...sdkMethods].filter((name) => !methodNames.has(name)).sort(),
          documentationOnly: [...methodNames].filter((name) => !sdkMethods.has(name)).sort(),
          xmlSha256: createHash("sha256").update(xml).digest("hex"),
          sdkSha256: createHash("sha256").update(sdk).digest("hex"),
        },
        null,
        2,
      ),
    );
  }
  const output = {
    schemaVersion: 1,
    source: { sitemapUrl, sha256: createHash("sha256").update(sitemap).digest("hex") },
    methods,
    events,
    references: referenceGroups(sitemap),
  };
  const serialized = execFileSync(
    process.execPath,
    [
      "node_modules/@biomejs/biome/bin/biome",
      "format",
      "--stdin-file-path=src/extensions/slack/index-data.json",
    ],
    { input: JSON.stringify(output), encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
  );
  const destination = new URL("../src/extensions/slack/index-data.json", import.meta.url);
  if (process.argv.includes("--check")) {
    if ((await readFile(destination, "utf8")) !== serialized)
      throw new Error("Slack index is stale");
  } else await writeFile(destination, serialized);
  console.log(
    `${methods.length} methods, ${events.length} events; ${urls.length} source pages; ${process.argv.includes("--refresh") ? "fresh fetch" : "cache-first (missing pages fetched)"}`,
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await build();
