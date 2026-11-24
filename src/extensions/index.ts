import { Extensions } from "../connections/extensions.ts";
import { airtableProvider } from "./airtable/operations.ts";
import { anthropicProvider } from "./anthropic/operations.ts";
import { databricksProvider } from "./databricks/operations.ts";
import { fredProvider } from "./fred/operations.ts";
import { githubProvider } from "./github/operations.ts";
import { googleProvider } from "./google/operations.ts";
import { hubspotProvider } from "./hubspot/operations.ts";
import { jiraProvider } from "./jira/operations.ts";
import { linearProvider } from "./linear/operations.ts";
import { microsoftgraphProvider } from "./microsoft-graph/operations.ts";
import { mulesoftProvider } from "./mulesoft/operations.ts";
import { notionProvider } from "./notion/operations.ts";
import { openaiProvider } from "./openai/operations.ts";
import { salesforceProvider } from "./salesforce/operations.ts";
import { servicenowProvider } from "./servicenow/operations.ts";
import { slackProvider } from "./slack/operations.ts";
import { snowflakeProvider } from "./snowflake/operations.ts";
import { stripeProvider } from "./stripe/operations.ts";
import { worldbankProvider } from "./worldbank/operations.ts";
import { zendeskProvider } from "./zendesk/operations.ts";

/** Import trusted provider packages and Job handlers here to enable them for this deployment. */
export function installedExtensions(): Extensions {
  return new Extensions({
    providerPackages: [
      zendeskProvider,
      servicenowProvider,
      stripeProvider,
      worldbankProvider,
      fredProvider,
      hubspotProvider,
      snowflakeProvider,
      databricksProvider,
      microsoftgraphProvider,
      googleProvider,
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
