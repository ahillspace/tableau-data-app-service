import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import pkg from "../package.json" with { type: "json" };
import specification from "../specification.json" with { type: "json" };
import { builtInProviders } from "../src/extensions/builtins.ts";
import { API_MAJOR } from "../src/extensions/provider.ts";
import slackReference from "../src/extensions/slack/index-data.json" with { type: "json" };
import { slackMethodCoverage } from "../src/extensions/slack/operations.ts";
import slackSurfaces from "../src/extensions/slack/surfaces.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));
const release = join(root, "dist", "release");
const staging = await mkdtemp(join(tmpdir(), "tdas-cli-pack-"));

try {
  await mkdir(release, { recursive: true });
  await build({
    entryPoints: [join(root, "dist", "cli", "tdas.js")],
    outfile: join(staging, "tdas.js"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node26",
    external: ["@napi-rs/keyring"],
  });
  await cp(join(root, "LICENSE"), join(staging, "LICENSE"));
  await cp(join(root, "THIRD_PARTY_NOTICES.md"), join(staging, "THIRD_PARTY_NOTICES.md"));
  await writeFile(
    join(staging, "package.json"),
    JSON.stringify(
      {
        name: "tdas-cli",
        version: pkg.version,
        description: "Tableau Data App Service CLI",
        type: "module",
        engines: pkg.engines,
        bin: { tdas: "tdas.js" },
        license: pkg.license,
        files: ["tdas.js", "LICENSE", "THIRD_PARTY_NOTICES.md"],
        dependencies: { "@napi-rs/keyring": pkg.dependencies["@napi-rs/keyring"] },
      },
      null,
      2,
    ),
  );
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", release], {
    cwd: staging,
    stdio: "inherit",
  });
  const filename = `tdas-cli-${pkg.version}.tgz`;
  const archive = await readFile(join(release, filename));
  await writeFile(
    join(release, "cli.json"),
    JSON.stringify({
      filename,
      version: pkg.version,
      bytes: archive.byteLength,
      sha256: createHash("sha256").update(archive).digest("hex"),
      nodeRange: pkg.engines.node,
    }),
  );
  await cp(join(root, "docs", "specification.html"), join(release, "specification.html"));
  const methods = slackReference.methods.map((method) => {
    const { operation, reason } = slackMethodCoverage(method);
    return { ...method, operation, supportReason: reason };
  });
  await mkdir(join(release, "providers"), { recursive: true });
  const guides = new Set(specification.documents.map((d) => d.id));
  const packages = builtInProviders
    .map((pkg) => ({
      id: pkg.id,
      version: pkg.version,
      ...(pkg.id === "slack"
        ? {
            guide: "/v1/tools/specification.html#documents/slack-capabilities",
            reference: "/v1/tools/providers/slack.html",
          }
        : guides.has(pkg.id)
          ? { guide: `/v1/tools/specification.html#documents/${pkg.id}` }
          : {}),
      operations: pkg.operations
        .map(({ name, contractMajor, description, requirements }) => ({
          name,
          contractMajor,
          description,
          ...(requirements ? { requirements } : {}),
        }))
        .sort((a, b) => a.name.localeCompare(b.name, "en")),
    }))
    .sort((a, b) => a.id.localeCompare(b.id, "en"));
  await writeFile(
    join(release, "providers", "index.json"),
    JSON.stringify({
      catalogVersion: 1,
      apiMajor: API_MAJOR,
      releaseVersion: pkg.version,
      packages,
    }),
  );
  const browserRoot = join(root, "src", "reference", "slack");
  await build({
    entryPoints: [join(browserRoot, "browser.ts")],
    outfile: join(release, "providers", "slack-reference.js"),
    bundle: true,
    platform: "browser",
    target: "es2022",
    format: "esm",
    minify: true,
  });
  await cp(join(browserRoot, "index.html"), join(release, "providers", "slack.html"));
  await cp(join(browserRoot, "style.css"), join(release, "providers", "slack-reference.css"));
  await writeFile(
    join(release, "providers", "slack.json"),
    JSON.stringify({ ...slackReference, methods, supplemental: slackSurfaces }),
  );
  const example = join(release, "example", "index.html");
  await mkdir(dirname(example), { recursive: true });
  await cp(join(root, "examples", "discovery", "index.html"), example);
} finally {
  await rm(staging, { recursive: true, force: true });
}
