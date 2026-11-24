import { Extensions } from "../connections/extensions.ts";
import { airtableProvider } from "./airtable/operations.ts";
import { anthropicProvider } from "./anthropic/operations.ts";
import { githubProvider } from "./github/operations.ts";
import { jiraProvider } from "./jira/operations.ts";
import { linearProvider } from "./linear/operations.ts";
import { mulesoftProvider } from "./mulesoft/operations.ts";
import { notionProvider } from "./notion/operations.ts";
import { openaiProvider } from "./openai/operations.ts";
import { salesforceProvider } from "./salesforce/operations.ts";
import { slackProvider } from "./slack/operations.ts";

/** Import trusted provider packages and Job handlers here to enable them for this deployment. */
export function installedExtensions(): Extensions {
  return new Extensions({
    providerPackages: [
      notionProvider,
      airtableProvider,
      salesforceProvider,
      mulesoftProvider,
      openaiProvider,
      anthropicProvider,
      linearProvider,
      jiraProvider,
      githubProvider,
      slackProvider,
    ],
  });
}
