import { Extensions } from "../connections/extensions.ts";
import { slackEnterpriseOperations } from "./slack/enterprise.ts";
import { slackProvider } from "./slack/operations.ts";

/** Import trusted provider packages and Job handlers here to enable them for this deployment. */
export function installedExtensions(): Extensions {
  return new Extensions({
    providerPackages: [
      { ...slackProvider, operations: [...slackProvider.operations, ...slackEnterpriseOperations] },
    ],
  });
}
