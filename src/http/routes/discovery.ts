import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { templates } from "../../catalog/index.ts";
import { type Extensions, operationRequiresConnection } from "../../connections/extensions.ts";
import type { ConnectionStatus } from "../../connections/service.ts";
import type { Definition } from "../../connections/types.ts";
import { API_MAJOR, authenticationMethods } from "../../extensions/provider.ts";
import { signInRequired } from "../../identity/sessions.ts";
import type { Principal } from "../../identity/types.ts";
import { BEARER_HEADER, readBearer } from "../auth.ts";
import type { Services } from "../services.ts";

type CliArtifact = {
  filename: string;
  version: string;
  bytes: number;
  sha256: string;
  nodeRange: string;
};

const releaseFiles = new URL("../../../dist/", import.meta.url);
const links = {
  sdk: "/v1/tools/sdk/index.js",
  sdkTypes: "/v1/tools/sdk/index.d.ts",
  sdkContractTypes: "/v1/tools/contracts/operator.d.ts",
  storageSdk: "/v1/tools/sdk/storage.js",
  storageSdkTypes: "/v1/tools/sdk/storage.d.ts",
  filesSdkTypes: "/v1/tools/sdk/files.d.ts",
  sdkExample: "/v1/tools/example/index.html",
  documentation: "/v1/tools/specification.html",
  providerCatalog: "/v1/tools/providers/index.json",
  slackCapabilities: "/v1/tools/providers/slack.json",
  slackReference: "/v1/tools/providers/slack.html",
  viewerSignIn: "/v1/tools/specification.html#documents/identity/app-sign-in",
  operatorSignIn: "/v1/tools/specification.html#documents/running",
};
const assets = [
  [links.sdk, "sdk/index.js", "text/javascript"],
  [links.sdkTypes, "sdk/sdk/index.d.ts", "text/plain"],
  [links.sdkContractTypes, "sdk/contracts/operator.d.ts", "text/plain"],
  [links.storageSdk, "sdk/storage.js", "text/javascript"],
  [links.storageSdkTypes, "sdk/sdk/storage.d.ts", "text/plain"],
  [links.filesSdkTypes, "sdk/sdk/files.d.ts", "text/plain"],
] as const;
const inventoryAssets = [
  [links.providerCatalog, "release/providers/index.json", "application/json"],
  [links.slackCapabilities, "release/providers/slack.json", "application/json"],
] as const;
const inventoryPaths = new Set<string>(inventoryAssets.map(([href]) => href));
/** The HTML pages, with the script and style that exist only for the Slack reference page. */
const documentationAssets = [
  [links.sdkExample, "release/example/index.html", "text/html"],
  [links.documentation, "release/specification.html", "text/html"],
  [links.slackReference, "release/providers/slack.html", "text/html"],
  [
    "/v1/tools/providers/slack-reference.js",
    "release/providers/slack-reference.js",
    "text/javascript",
  ],
  ["/v1/tools/providers/slack-reference.css", "release/providers/slack-reference.css", "text/css"],
] as const;
const documentationPaths = new Set<string>(documentationAssets.map(([href]) => href));
/** Whether an href, ignoring its fragment, points into the HTML documentation. */
const documentationHref = (href: string) => documentationPaths.has(href.split("#", 1)[0] as string);
const withoutDocumentation = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(value).filter(
      ([, field]) => typeof field !== "string" || !documentationHref(field),
    ),
  ) as Partial<T>;

const nativeHref = (id: string) => `/v1/native/${encodeURIComponent(id)}`;

function operations(
  extensions: Extensions,
  definition: Definition & { retired?: boolean },
  connection: ConnectionStatus | "per-viewer",
  operator: boolean,
  operatorSetupRequired = false,
) {
  return Object.entries(definition.operations ?? {}).flatMap(([name, binding]) => {
    if (!binding.enabled && !operator) return [];
    const resolved = extensions.resolve(name, binding, definition);
    const installed = resolved.installed;
    const operation = installed?.operation;
    const reason = !binding.enabled
      ? "detached"
      : definition.retired
        ? "definition-retired"
        : !definition.enabled
          ? "definition-disabled"
          : resolved.ready
            ? undefined
            : resolved.reason;
    const needsConnection =
      operation && operationRequiresConnection(operation, definition) && connection !== "connected";
    const needsOperatorSetup =
      operation && operationRequiresConnection(operation, definition) && operatorSetupRequired;
    const state = reason
      ? reason === "detached"
        ? "detached"
        : "unavailable"
      : needsOperatorSetup
        ? "setup_required"
        : needsConnection
          ? definition.ownership === "personal"
            ? "connect_required"
            : "setup_required"
          : "available";
    return [
      {
        name,
        state,
        ...(reason
          ? { reason }
          : needsOperatorSetup
            ? { reason: "operator-setup-required" }
            : needsConnection
              ? { reason: connection }
              : {}),
        method: "POST",
        href: `/v1/capabilities/${encodeURIComponent(definition.id)}/${encodeURIComponent(name)}`,
        contractMajor: binding.contractMajor,
        ...(installed
          ? {
              contract: {
                contractMajor: installed.contract.contractMajor,
                description: installed.contract.description,
                input: installed.contract.input,
                output: installed.contract.output,
                example: installed.contract.example,
                errors: [
                  "invalid-request",
                  "capability-not-found",
                  "capability-unavailable",
                  "capability-failed",
                  "capability-result-invalid",
                  ...(operation && operationRequiresConnection(operation, definition)
                    ? ["not-connected", "needs-authorization"]
                    : []),
                  ...installed.contract.errors,
                ],
                ...(operator ? { options: installed.contract.options } : {}),
              },
            }
          : {}),
        ...(operator
          ? {
              options: binding.options,
              ...(reason === "operation-missing" || reason === "contract-major-mismatch"
                ? {
                    remediation: {
                      packageId: name.split(".")[0],
                      definitionHref: `/v1/admin/definitions/${encodeURIComponent(definition.id)}`,
                    },
                  }
                : {}),
            }
          : {}),
      },
    ];
  });
}

/** The released provider catalog without its guide and reference links into the documentation. */
function withoutGuideLinks(released: Buffer): Buffer {
  const catalog = JSON.parse(released.toString("utf8")) as { packages: object[] };
  return Buffer.from(
    JSON.stringify({ ...catalog, packages: catalog.packages.map(withoutDocumentation) }),
  );
}

async function serviceViews(services: Services, principal: Principal, documentation: boolean) {
  const operator = principal.kind === "operator";
  const contributions = await Promise.all(
    (services.services ?? []).map(async ({ id, contractHref, mounted }) => {
      if (!mounted) return operator ? { id, state: "disabled" } : undefined;
      const view = await mounted.discover(principal);
      return (
        view && {
          id,
          ...(documentation || !documentationHref(contractHref) ? { contractHref } : {}),
          ...view,
        }
      );
    }),
  );
  return contributions.filter((view) => view !== undefined);
}

export async function discoveryRoutes(app: FastifyInstance, services: Services): Promise<void> {
  const artifact = JSON.parse(
    await readFile(new URL("release/cli.json", releaseFiles), "utf8"),
  ) as CliArtifact;
  const { filename, version, bytes, sha256, nodeRange } = artifact;
  if (filename !== `tdas-cli-${version}.tgz`) throw new Error("Invalid CLI artifact filename");
  const archive = await readFile(new URL(`release/${filename}`, releaseFiles));
  if (archive.byteLength !== bytes || createHash("sha256").update(archive).digest("hex") !== sha256)
    throw new Error("CLI artifact does not match its release manifest");
  const downloadFilename = "tdas-cli.tgz";
  const archiveHref = `/v1/tools/${downloadFilename}`;
  app.get(archiveHref, async (_request, reply) =>
    reply
      .type("application/gzip")
      .header("content-disposition", `attachment; filename="${downloadFilename}"`)
      .send(archive),
  );
  // With the documentation off its files are never read, so a release may omit them.
  const documentation = services.toolsHtmlEnabled === true;
  const authenticate = async (request: FastifyRequest, reply: FastifyReply): Promise<Principal> => {
    reply.header("vary", BEARER_HEADER).header("cache-control", "private, no-store");
    const bearer = readBearer(request);
    const signedIn = await services.identity.authenticate(bearer);
    if (!signedIn) throw signInRequired();
    return signedIn.kind === "operator" ? services.identity.authenticateOperator(bearer) : signedIn;
  };
  const assetSha256 = Object.fromEntries(
    await Promise.all(
      [...assets, ...inventoryAssets, ...(documentation ? documentationAssets : [])].map(
        async ([href, file, type]) => {
          const released = await readFile(new URL(file, releaseFiles));
          const body =
            href === links.providerCatalog && !documentation
              ? withoutGuideLinks(released)
              : released;
          app.get(href, async (request, reply) => {
            if (inventoryPaths.has(href)) await authenticate(request, reply);
            return reply.type(type).send(body);
          });
          return [href, createHash("sha256").update(body).digest("hex")];
        },
      ),
    ),
  );
  const publicServices = (services.services ?? []).flatMap(({ id, mounted, publicHref }) =>
    mounted && publicHref ? [{ id, href: publicHref }] : [],
  );

  const cli = {
    href: archiveHref,
    bytes,
    sha256,
    nodeRange,
    prerequisites: [
      "npm registry access for runtime dependencies",
      "A system credential store for operator and viewer sign-in",
    ],
    install: `Download the archive, verify SHA-256, then run npm install ./${downloadFilename}.`,
  };
  const bootstrapView = {
    cli,
    links: {
      sdk: links.sdk,
      sdkTypes: links.sdkTypes,
      sdkContractTypes: links.sdkContractTypes,
      ...(documentation
        ? {
            sdkExample: links.sdkExample,
            documentation: links.documentation,
            viewerSignIn: links.viewerSignIn,
            operatorSignIn: links.operatorSignIn,
          }
        : {}),
    },
  };
  const releaseView = {
    discoveryVersion: 1,
    apiMajor: API_MAJOR,
    serverVersion: version,
    supported: { authentication: authenticationMethods, ownership: ["shared", "personal"] },
    cli: { version, ...cli },
    links: documentation ? links : withoutDocumentation(links),
    assetSha256,
    ...(publicServices.length ? { publicServices } : {}),
  };

  app.get("/v1/discovery", async (request, reply) => {
    reply.header("vary", BEARER_HEADER);
    if (request.headers[BEARER_HEADER] === undefined) return bootstrapView;
    const principal = await authenticate(request, reply);
    const operator = principal.kind === "operator";
    const extensions = services.connections.definitions.extensions;
    const install = {
      definitionsHref: "/v1/definitions",
      jobsHref: "/v1/jobs",
      ...(services.events?.ready ? { eventsHref: "/v1/events/stream" } : {}),
      ...(operator && services.consoleEnabled ? { consoleHref: "/console" } : {}),
    };
    const serviceState = await serviceViews(services, principal, documentation);
    if (operator) {
      const definitions = await services.connections.definitions.listForOperators();
      return {
        ...releaseView,
        install,
        services: serviceState,
        providers: definitions.map((definition) => {
          const status =
            definition.authentication.method === "none"
              ? "connected"
              : definition.ownership === "personal"
                ? "per-viewer"
                : definition.credential.set
                  ? definition.connectionCounts.needsAuthorization > 0
                    ? "needs-authorization"
                    : "connected"
                  : "not-connected";
          return {
            ...definition,
            connection: { status },
            nativeHref: nativeHref(definition.id),
            operations: operations(
              extensions,
              definition,
              status,
              true,
              definition.setup.missing.some((field) => field.startsWith("secrets.")),
            ),
          };
        }),
        operator: {
          packages: extensions.packages().map((pkg) => ({
            ...pkg,
            href: `/v1/admin/packages/${encodeURIComponent(pkg.id)}`,
          })),
          events: services.events
            ? services.events.ready
              ? "available"
              : "unavailable"
            : "disabled",
          links: {
            definitions: "/v1/admin/definitions",
            connections: "/v1/admin/connections",
            presets: "/v1/admin/catalog",
            packages: "/v1/admin/packages",
            providerOperations: "/v1/admin/provider-operations",
          },
          presets: templates.map(({ id, name }) => ({ id, name })),
        },
      };
    }
    const providers = await services.connections.appDefinitions(principal);
    return {
      ...releaseView,
      install,
      services: serviceState,
      providers: providers.map(
        ({
          definition,
          operatorSetupRequired,
          view: { status, account, authorizedAt, scopes, ...view },
        }) => ({
          ...view,
          connection: { status, account, authorizedAt, scopes },
          nativeHref: nativeHref(definition.id),
          operations: operations(extensions, definition, status, false, operatorSetupRequired),
        }),
      ),
    };
  });
}
