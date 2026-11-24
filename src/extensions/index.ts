import { Extensions } from "../connections/extensions.ts";
import { builtInProviders } from "./builtins.ts";

/** Register deployment-specific packages and Job handlers here; this registry is visible to operators. */
export function installedExtensions(): Extensions {
  return new Extensions({ providerPackages: builtInProviders });
}
