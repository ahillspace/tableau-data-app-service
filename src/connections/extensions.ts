import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AWS_JSON_SERVICES } from "../contracts/operator.ts";
import {
  API_MAJOR,
  authenticationMethods,
  operationName,
  type ProviderOperation,
  type ProviderPackage,
  placementKinds,
} from "../extensions/provider.ts";
import type { FieldError } from "../platform/errors.ts";
import { fieldErrorOptions, fieldErrors } from "../platform/validation.ts";
import { matchesApiHost, normalizeApiHost } from "./hosts.ts";
import type {
  CredentialLease,
  Definition,
  OperationBinding,
  OperationBindings,
  ProtocolFetch,
} from "./types.ts";
export type Account = { id: string; name: string | null };
export type ExtensionContext = { fetch: ProtocolFetch; signal: AbortSignal };
export type JobHandlerDefinition = {
  readonly name: string;
  /** Whether an interrupted run may start again; the provider may have acted on the first run. */
  readonly retrySafe: boolean;
  /** Explicitly declares which connection definitions this handler can use. */
  appliesTo(definition: Definition): boolean;
  /** Settled failures are retried only when the handler declares a retry count. */
  readonly retries?: { attempts: number; backoffSeconds: number };
  readonly limits?: { inputBytes?: number; resultBytes?: number; runtimeSeconds?: number };
  validateInput?(input: unknown): FieldError[];
  run(context: JobRunContext): Promise<JobStepResult>;
  /** Asks the external system to stop a waiting Job's task. Only confirmed-stopped proves its terminal outcome; void/requested merely acknowledge a request. */
  cancel?(context: JobCancelContext): Promise<void | { kind: "requested" | "confirmed-stopped" }>;
};

export type JobCancelContext = {
  externalTaskId: string;
  checkout(): Promise<CredentialLease>;
  fetch: ProtocolFetch;
  signal: AbortSignal;
};

export type JobRunContext = {
  /** The durable external task ID from an earlier wait, including scheduled polls. */
  externalTaskId: string | undefined;
  input: unknown;
  /** The callback body when an external task resumed the Job, otherwise undefined. */
  resume: unknown;
  attempt: number;
  checkout(): Promise<CredentialLease>;
  fetch: ProtocolFetch;
  progress(value: unknown): Promise<void>;
  /**
   * Issues this run's callback: a URL the external task calls when it is done, and the verifier the
   * handler returns in its wait. A callback that arrives before the wait is recorded still resumes the Job.
   */
  callback(): Promise<{ url: string; verifier: string }>;
  signal: AbortSignal;
};

export type JobStepResult =
  | { kind: "succeeded"; result: unknown }
  | { kind: "failed"; code: string; message: string }
  | {
      kind: "wait";
      externalTaskId: string;
      /** Optional time to run again and check status without a callback. */
      checkAt?: Date;
    }
  | { kind: "cancelled"; remoteEffectsUnknown: boolean };

const packageId = /^[a-z][a-z0-9-]{0,62}$/;
const packageVersion =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const requirementsSchema = z.strictObject({
  awsJsonService: z.enum(AWS_JSON_SERVICES).optional(),
  credentialPlacements: z.array(z.enum(placementKinds)).min(1).optional(),
  authentication: z.array(z.enum(authenticationMethods)).min(1).optional(),
  ownership: z
    .array(z.enum(["personal", "shared"]))
    .min(1)
    .optional(),
  apiHosts: z
    .array(z.string().refine((host) => !!normalizeApiHost(host, false)))
    .min(1)
    .optional(),
  connection: z.boolean().optional(),
});

const jsonOptions = z.record(z.string(), z.json());

/** Verify that parsed options remain valid and unchanged after persistence. */
function durableOptions(operation: ProviderOperation, parsed: unknown, path: string) {
  const json = jsonOptions.safeParse(parsed, fieldErrorOptions);
  if (!json.success) return { errors: fieldErrors(json.error, path) };
  const options = JSON.parse(JSON.stringify(json.data)) as typeof json.data;
  const reloaded = operation.options.safeParse(options);
  if (!reloaded.success || !isDeepStrictEqual(options, reloaded.data))
    return { errors: [{ path, rule: "stable-json-options" }] };
  return { errors: [], options };
}

/** Schema defaults may add fields, but resolution must not change or remove saved values. */
function preservesSavedOptions(saved: z.JSONType, parsed: unknown): boolean {
  if (saved === null || typeof saved !== "object") return Object.is(saved, parsed);
  if (Array.isArray(saved))
    return (
      Array.isArray(parsed) &&
      saved.length === parsed.length &&
      saved.every((value, index) => preservesSavedOptions(value, parsed[index]))
    );
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  return Object.entries(saved).every(
    ([key, value]) =>
      Object.hasOwn(parsed, key) &&
      preservesSavedOptions(value, (parsed as Record<string, unknown>)[key]),
  );
}

type InstalledOperation = {
  operation: ProviderOperation;
  contract: {
    contractMajor: number;
    description: string;
    input: { [key: string]: unknown };
    output: { [key: string]: unknown };
    options: { [key: string]: unknown };
    example: z.JSONType;
    errors: readonly string[];
  };
};

function operationContract({ operation, contract }: InstalledOperation) {
  return {
    name: operation.name,
    ...contract,
    ...(operation.requirements ? { requirements: operation.requirements } : {}),
  };
}

/** Public authentication has no credential lifecycle; other modes honor the operation's requirement. */
export function operationRequiresConnection(
  operation: ProviderOperation,
  definition: Definition,
): boolean {
  return operation.requirements?.connection === true && definition.authentication.method !== "none";
}

// Diagnostics omit invalid prerequisite fields; execution supplies a complete definition.
type OperationDefinition = Pick<
  Definition,
  "authentication" | "credentialPlacement" | "ownership" | "apiHosts"
>;

function supportsDefinition(
  operation: ProviderOperation,
  definition: Partial<OperationDefinition>,
): boolean {
  const requirements = operation.requirements;
  const apiHosts = definition.apiHosts;
  return (
    (!requirements?.connection ||
      !definition.authentication ||
      definition.authentication.method !== "none" ||
      requirements.authentication?.includes("none") === true) &&
    (!requirements?.authentication ||
      !definition.authentication ||
      requirements.authentication.includes(definition.authentication.method)) &&
    (!requirements?.awsJsonService ||
      !definition.credentialPlacement ||
      (definition.credentialPlacement.kind === "aws-sigv4" &&
        definition.credentialPlacement.service === requirements.awsJsonService)) &&
    (!requirements?.credentialPlacements ||
      !definition.credentialPlacement ||
      requirements.credentialPlacements.includes(definition.credentialPlacement.kind)) &&
    (!requirements?.ownership ||
      !definition.ownership ||
      requirements.ownership.includes(definition.ownership)) &&
    (!requirements?.apiHosts ||
      !apiHosts ||
      requirements.apiHosts.every((host) => apiHosts.some((base) => matchesApiHost(base, host))))
  );
}

function supportsOptionHosts(
  operation: ProviderOperation,
  options: unknown,
  definition: Partial<OperationDefinition>,
): boolean {
  const hosts = operation.requiredApiHosts?.(options) ?? [];
  const placement = definition.credentialPlacement;
  return hosts.every(
    (host) =>
      (!definition.apiHosts || definition.apiHosts.some((base) => matchesApiHost(base, host))) &&
      (!operation.requirements?.awsJsonService ||
        !placement ||
        (placement.kind === "aws-sigv4" &&
          normalizeApiHost(host, false) ===
            `https://${placement.service}.${placement.region}.amazonaws.com`)),
  );
}

function installOperation(operation: ProviderOperation): InstalledOperation {
  try {
    const {
      contractMajor,
      description,
      errors = [],
      example,
      input,
      options,
      output,
      requirements,
      run,
    } = operation;
    if (
      !Number.isSafeInteger(contractMajor) ||
      contractMajor < 1 ||
      typeof description !== "string" ||
      !description.trim() ||
      typeof run !== "function" ||
      (operation.requiredApiHosts !== undefined &&
        typeof operation.requiredApiHosts !== "function") ||
      (operation.exactInputIntegers !== undefined &&
        typeof operation.exactInputIntegers !== "boolean") ||
      (requirements !== undefined && !requirementsSchema.safeParse(requirements).success) ||
      !z.array(z.string().min(1)).safeParse(errors).success ||
      !z.json().safeParse(example).success ||
      !input.safeParse(example).success
    )
      throw new Error();
    const optionsContract = z.toJSONSchema(options, { io: "input" });
    if (optionsContract.type !== "object" || z.toJSONSchema(options).type !== "object")
      throw new Error();
    return {
      operation,
      contract: {
        contractMajor,
        description,
        options: optionsContract,
        input: z.toJSONSchema(input, { io: "input" }),
        output: z.toJSONSchema(output),
        example,
        errors,
      },
    };
  } catch {
    throw new Error(`Invalid provider operation descriptor: ${operation.name}`);
  }
}

/** Trusted provider operations and Job handlers are explicitly installed at deployment. */
export class Extensions {
  readonly #handlers = new Map<string, JobHandlerDefinition>();
  readonly #operations = new Map<string, InstalledOperation>();
  readonly #packages = new Map<string, string>();
  constructor(
    options: {
      jobHandlers?: readonly JobHandlerDefinition[];
      providerPackages?: readonly ProviderPackage[];
    } = {},
  ) {
    for (const handler of options.jobHandlers ?? []) {
      if (
        !packageId.test(handler.name) ||
        this.#handlers.has(handler.name) ||
        typeof handler.appliesTo !== "function"
      )
        throw new Error("Invalid or duplicate Job handler name");
      this.#handlers.set(handler.name, handler);
    }
    for (const provider of options.providerPackages ?? []) {
      if (!provider || typeof provider.id !== "string" || !packageId.test(provider.id))
        throw new Error("Invalid provider package ID");
      if (this.#packages.has(provider.id))
        throw new Error(`Duplicate provider package: ${provider.id}`);
      if (provider.apiMajor !== API_MAJOR)
        throw new Error(`Incompatible provider API major: ${provider.id}`);
      if (
        typeof provider.version !== "string" ||
        !packageVersion.test(provider.version) ||
        !Array.isArray(provider.operations)
      )
        throw new Error(`Invalid provider package descriptor: ${provider.id}`);
      this.#packages.set(provider.id, provider.version);
      for (const operation of provider.operations) {
        if (
          !operation ||
          typeof operation.name !== "string" ||
          !operationName.test(operation.name) ||
          !operation.name.startsWith(`${provider.id}.`) ||
          this.#operations.has(operation.name)
        )
          throw new Error(
            `Invalid or duplicate operation name in provider package: ${provider.id}`,
          );
        this.#operations.set(operation.name, installOperation(operation));
      }
    }
  }
  handler(name: string): { handler: JobHandlerDefinition } | undefined {
    const handler = this.#handlers.get(name);
    return handler ? { handler } : undefined;
  }
  resolve(name: string, binding: OperationBinding, definition: Definition) {
    const installed = this.#operations.get(name);
    if (!installed) return { ready: false, reason: "operation-missing" } as const;
    if (installed.operation.contractMajor !== binding.contractMajor)
      return { ready: false, reason: "contract-major-mismatch" } as const;
    if (!supportsDefinition(installed.operation, definition))
      return { ready: false, installed, reason: "definition-requirements" } as const;
    const parsed = installed.operation.options.safeParse(binding.options);
    if (!parsed.success || !preservesSavedOptions(binding.options, parsed.data))
      return { ready: false, installed, reason: "operation-options-invalid" } as const;
    if (!supportsOptionHosts(installed.operation, parsed.data, definition))
      return { ready: false, installed, reason: "definition-requirements" } as const;
    return { ready: true as const, installed, options: parsed.data };
  }
  packages(): { id: string; version: string }[] {
    return [...this.#packages].map(([id, version]) => ({ id, version }));
  }
  /** Search compact descriptors without constructing the input and output schemas for each hit. */
  operationSummaries(words: readonly string[], packageId?: string) {
    const summaries: { name: string; description: string; contractMajor: number }[] = [];
    for (const {
      operation: { name, description, contractMajor },
    } of this.#operations.values()) {
      if (packageId && !name.startsWith(packageId + ".")) continue;
      const text = (name + " " + description).toLowerCase();
      if (words.every((word) => text.includes(word)))
        summaries.push({ name, description, contractMajor });
    }
    return summaries;
  }
  packageContract(id: string) {
    const version = this.#packages.get(id);
    if (version === undefined) return undefined;
    const operations = [...this.#operations.values()]
      .filter(({ operation }) => operation.name.startsWith(`${id}.`))
      .map(operationContract);
    return { id, version, operations };
  }
  operationContract(packageId: string, name: string) {
    if (!this.#packages.has(packageId) || !name.startsWith(`${packageId}.`)) return undefined;
    const installed = this.#operations.get(name);
    return installed && operationContract(installed);
  }
  validateBindings(
    definition: Pick<Definition, "operations"> & Partial<Definition>,
    previous: OperationBindings = {},
  ) {
    const operations = { ...definition.operations };
    const errors: FieldError[] = [];
    for (const [name, binding] of Object.entries(operations)) {
      const before = previous[name];
      const retainedOptions =
        before !== undefined && isDeepStrictEqual(before.options, binding.options);
      // Removals or redeployments must not invalidate unrelated edits or a straight detachment.
      if (
        before &&
        before.contractMajor === binding.contractMajor &&
        retainedOptions &&
        (before.enabled === binding.enabled || !binding.enabled)
      )
        continue;
      const path = `operations.${name}`;
      const installed = this.#operations.get(name);
      if (!installed || installed.operation.contractMajor !== binding.contractMajor) {
        errors.push({ path: `${path}.contractMajor`, rule: "installed-operation-contract" });
        continue;
      }
      const { operation } = installed;
      const optionPath = `${path}.options`;
      const input = operation.options.safeParse(binding.options, fieldErrorOptions);
      const parsed = !input.success
        ? { errors: fieldErrors(input.error, optionPath) }
        : retainedOptions && !preservesSavedOptions(binding.options, input.data)
          ? { errors: [{ path: optionPath, rule: "stable-json-options" }] }
          : durableOptions(operation, input.data, optionPath);
      if (
        !supportsDefinition(operation, definition) ||
        (parsed.options && !supportsOptionHosts(operation, parsed.options, definition))
      )
        errors.push({ path, rule: "operation-definition-requirements" });
      if (!parsed.options) errors.push(...parsed.errors);
      else operations[name] = { ...binding, options: parsed.options };
    }
    return { errors, operations };
  }
}
