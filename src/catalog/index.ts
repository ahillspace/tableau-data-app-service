import { z } from "zod";
import { definitionTemplateSchema, validateDefinition } from "../connections/validation.ts";
import type { CatalogTemplate } from "../contracts/operator.ts";
import adobeAnalytics from "./templates/adobe-analytics.json" with { type: "json" };
import airbyteCloud from "./templates/airbyte-cloud.json" with { type: "json" };
import airtable from "./templates/airtable.json" with { type: "json" };
import amazonS3 from "./templates/amazon-s3.json" with { type: "json" };
import amplitudeDeveloperToken from "./templates/amplitude-developer-token.json" with {
  type: "json",
};
import amplitudeProject from "./templates/amplitude-project.json" with { type: "json" };
import anthropic from "./templates/anthropic.json" with { type: "json" };
import anthropicUsage from "./templates/anthropic-usage.json" with { type: "json" };
import apiKey from "./templates/api-key.json" with { type: "json" };
import appStoreConnect from "./templates/app-store-connect.json" with { type: "json" };
import arcgisFeatures from "./templates/arcgis-features.json" with { type: "json" };
import argocdApiToken from "./templates/argocd-api-token.json" with { type: "json" };
import asanaOauth from "./templates/asana-oauth.json" with { type: "json" };
import asanaPat from "./templates/asana-pat.json" with { type: "json" };
import assemblyaiEu from "./templates/assemblyai-eu.json" with { type: "json" };
import assemblyaiUs from "./templates/assemblyai-us.json" with { type: "json" };
import atlan from "./templates/atlan.json" with { type: "json" };
import awsAthena from "./templates/aws-athena.json" with { type: "json" };
import awsCloudwatchLogs from "./templates/aws-cloudwatch-logs.json" with { type: "json" };
import awsCostExplorer from "./templates/aws-cost-explorer.json" with { type: "json" };
import awsDynamodb from "./templates/aws-dynamodb.json" with { type: "json" };
import awsGlue from "./templates/aws-glue.json" with { type: "json" };
import awsRedshiftData from "./templates/aws-redshift-data.json" with { type: "json" };
import azureBlobStorage from "./templates/azure-blob-storage.json" with { type: "json" };
import azureDevopsEvents from "./templates/azure-devops-events.json" with { type: "json" };
import azureDevopsOauth from "./templates/azure-devops-oauth.json" with { type: "json" };
import azureDevopsPat from "./templates/azure-devops-pat.json" with { type: "json" };
import azureMonitorLogs from "./templates/azure-monitor-logs.json" with { type: "json" };
import azureOpenaiEntra from "./templates/azure-openai-entra.json" with { type: "json" };
import azureOpenaiKey from "./templates/azure-openai-key.json" with { type: "json" };
import bamboohr from "./templates/bamboohr.json" with { type: "json" };
import bedrockApiKey from "./templates/bedrock-api-key.json" with { type: "json" };
import bedrockIam from "./templates/bedrock-iam.json" with { type: "json" };
import bigcommerce from "./templates/bigcommerce.json" with { type: "json" };
import bitbucketApiToken from "./templates/bitbucket-api-token.json" with { type: "json" };
import bitbucketOauth from "./templates/bitbucket-oauth.json" with { type: "json" };
import bls from "./templates/bls.json" with { type: "json" };
import boomi from "./templates/boomi.json" with { type: "json" };
import box from "./templates/box.json" with { type: "json" };
import brevoApiKey from "./templates/brevo-api-key.json" with { type: "json" };
import buildkite from "./templates/buildkite.json" with { type: "json" };
import censusData from "./templates/census-data.json" with { type: "json" };
import censusMetadata from "./templates/census-metadata.json" with { type: "json" };
import chargebee from "./templates/chargebee.json" with { type: "json" };
import circleci from "./templates/circleci.json" with { type: "json" };
import ckan from "./templates/ckan.json" with { type: "json" };
import clickhouse from "./templates/clickhouse.json" with { type: "json" };
import cloudflare from "./templates/cloudflare.json" with { type: "json" };
import cohere from "./templates/cohere.json" with { type: "json" };
import collibra from "./templates/collibra.json" with { type: "json" };
import confluenceCloud from "./templates/confluence-cloud.json" with { type: "json" };
import confluenceCloudOauth from "./templates/confluence-cloud-oauth.json" with { type: "json" };
import contentfulEuDeliveryToken from "./templates/contentful-eu-delivery-token.json" with {
  type: "json",
};
import contentfulUsDeliveryToken from "./templates/contentful-us-delivery-token.json" with {
  type: "json",
};
import crossref from "./templates/crossref.json" with { type: "json" };
import databricksOauth from "./templates/databricks-oauth.json" with { type: "json" };
import databricksPat from "./templates/databricks-pat.json" with { type: "json" };
import datadogApiKeys from "./templates/datadog-api-keys.json" with { type: "json" };
import datahub from "./templates/datahub.json" with { type: "json" };
import dbtCloud from "./templates/dbt-cloud.json" with { type: "json" };
import dbtCloudDiscovery from "./templates/dbt-cloud-discovery.json" with { type: "json" };
import deeplFree from "./templates/deepl-free.json" with { type: "json" };
import deeplPro from "./templates/deepl-pro.json" with { type: "json" };
import discord from "./templates/discord.json" with { type: "json" };
import dockerHub from "./templates/docker-hub.json" with { type: "json" };
import docusignDemo from "./templates/docusign-demo.json" with { type: "json" };
import docusignProduction from "./templates/docusign-production.json" with { type: "json" };
import domo from "./templates/domo.json" with { type: "json" };
import dremioAccessToken from "./templates/dremio-access-token.json" with { type: "json" };
import dropbox from "./templates/dropbox.json" with { type: "json" };
import dynamics365BusinessCentral from "./templates/dynamics365-business-central.json" with {
  type: "json",
};
import ebaySell from "./templates/ebay-sell.json" with { type: "json" };
import ebaySellOauth from "./templates/ebay-sell-oauth.json" with { type: "json" };
import ecb from "./templates/ecb.json" with { type: "json" };
import eia from "./templates/eia.json" with { type: "json" };
import elasticsearchApiKey from "./templates/elasticsearch-api-key.json" with { type: "json" };
import elasticsearchBasic from "./templates/elasticsearch-basic.json" with { type: "json" };
import eurostat from "./templates/eurostat.json" with { type: "json" };
import fastly from "./templates/fastly.json" with { type: "json" };
import figmaOauth from "./templates/figma-oauth.json" with { type: "json" };
import figmaPat from "./templates/figma-pat.json" with { type: "json" };
import fivetran from "./templates/fivetran.json" with { type: "json" };
import fred from "./templates/fred.json" with { type: "json" };
import freshdesk from "./templates/freshdesk.json" with { type: "json" };
import gbfs from "./templates/gbfs.json" with { type: "json" };
import gemini from "./templates/gemini.json" with { type: "json" };
import github from "./templates/github.json" with { type: "json" };
import githubApp from "./templates/github-app.json" with { type: "json" };
import githubEvents from "./templates/github-events.json" with { type: "json" };
import githubOauth from "./templates/github-oauth.json" with { type: "json" };
import gitlab from "./templates/gitlab.json" with { type: "json" };
import googleAdsOauth from "./templates/google-ads-oauth.json" with { type: "json" };
import googleAdsServiceAccount from "./templates/google-ads-service-account.json" with {
  type: "json",
};
import googleAnalytics from "./templates/google-analytics.json" with { type: "json" };
import googleBigquery from "./templates/google-bigquery.json" with { type: "json" };
import googleCalendar from "./templates/google-calendar.json" with { type: "json" };
import googleCloudMonitoringOauth from "./templates/google-cloud-monitoring-oauth.json" with {
  type: "json",
};
import googleCloudMonitoringServiceAccount from "./templates/google-cloud-monitoring-service-account.json" with {
  type: "json",
};
import googleCloudStorage from "./templates/google-cloud-storage.json" with { type: "json" };
import googleDrive from "./templates/google-drive.json" with { type: "json" };
import googleMerchantOauth from "./templates/google-merchant-oauth.json" with { type: "json" };
import googleMerchantServiceAccount from "./templates/google-merchant-service-account.json" with {
  type: "json",
};
import googlePlayReporting from "./templates/google-play-reporting.json" with { type: "json" };
import googleSearchConsole from "./templates/google-search-console.json" with { type: "json" };
import googleServiceAccount from "./templates/google-service-account.json" with { type: "json" };
import googleSheets from "./templates/google-sheets.json" with { type: "json" };
import googleWorkspaceReports from "./templates/google-workspace-reports.json" with {
  type: "json",
};
import grafana from "./templates/grafana.json" with { type: "json" };
import greenhouse from "./templates/greenhouse.json" with { type: "json" };
import groq from "./templates/groq.json" with { type: "json" };
import harvest from "./templates/harvest.json" with { type: "json" };
import hcpTerraformToken from "./templates/hcp-terraform-token.json" with { type: "json" };
import honeycombEuConfigurationKey from "./templates/honeycomb-eu-configuration-key.json" with {
  type: "json",
};
import honeycombUsConfigurationKey from "./templates/honeycomb-us-configuration-key.json" with {
  type: "json",
};
import hubspotOauth from "./templates/hubspot-oauth.json" with { type: "json" };
import hubspotPrivate from "./templates/hubspot-private.json" with { type: "json" };
import huggingfaceHub from "./templates/huggingface-hub.json" with { type: "json" };
import intercom from "./templates/intercom.json" with { type: "json" };
import intercomAu from "./templates/intercom-au.json" with { type: "json" };
import intercomEu from "./templates/intercom-eu.json" with { type: "json" };
import jiraAdminEvents from "./templates/jira-admin-events.json" with { type: "json" };
import jiraCloud from "./templates/jira-cloud.json" with { type: "json" };
import jiraCloudOauth from "./templates/jira-cloud-oauth.json" with { type: "json" };
import jiraSoftwareOauth from "./templates/jira-software-oauth.json" with { type: "json" };
import klaviyo from "./templates/klaviyo.json" with { type: "json" };
import kubernetes from "./templates/kubernetes.json" with { type: "json" };
import linearApiKey from "./templates/linear-api-key.json" with { type: "json" };
import linearEvents from "./templates/linear-events.json" with { type: "json" };
import linearOauth from "./templates/linear-oauth.json" with { type: "json" };
import linkedinMarketingOauth from "./templates/linkedin-marketing-oauth.json" with {
  type: "json",
};
import lokiBasic from "./templates/loki-basic.json" with { type: "json" };
import lokiBearer from "./templates/loki-bearer.json" with { type: "json" };
import looker from "./templates/looker.json" with { type: "json" };
import lookerOauth from "./templates/looker-oauth.json" with { type: "json" };
import mailchimp from "./templates/mailchimp.json" with { type: "json" };
import marketo from "./templates/marketo.json" with { type: "json" };
import marketoCustomService from "./templates/marketo-custom-service.json" with { type: "json" };
import mattermost from "./templates/mattermost.json" with { type: "json" };
import metaMarketing from "./templates/meta-marketing.json" with { type: "json" };
import metaMarketingProof from "./templates/meta-marketing-proof.json" with { type: "json" };
import metabaseApiKey from "./templates/metabase-api-key.json" with { type: "json" };
import microsoftDataverse from "./templates/microsoft-dataverse.json" with { type: "json" };
import microsoftEntraReporting from "./templates/microsoft-entra-reporting.json" with {
  type: "json",
};
import microsoftFabric from "./templates/microsoft-fabric.json" with { type: "json" };
import microsoftGraph from "./templates/microsoft-graph.json" with { type: "json" };
import microsoftPlanner from "./templates/microsoft-planner.json" with { type: "json" };
import microsoftTeams from "./templates/microsoft-teams.json" with { type: "json" };
import microsoftTeamsDelivery from "./templates/microsoft-teams-delivery.json" with {
  type: "json",
};
import mistral from "./templates/mistral.json" with { type: "json" };
import mixpanelServiceAccount from "./templates/mixpanel-service-account.json" with {
  type: "json",
};
import monday from "./templates/monday.json" with { type: "json" };
import mulesoftClientBasic from "./templates/mulesoft-client-basic.json" with { type: "json" };
import mulesoftClientHeaders from "./templates/mulesoft-client-headers.json" with { type: "json" };
import mulesoftExchange from "./templates/mulesoft-exchange.json" with { type: "json" };
import mulesoftMonitoring from "./templates/mulesoft-monitoring.json" with { type: "json" };
import mulesoftMonitoringEu from "./templates/mulesoft-monitoring-eu.json" with { type: "json" };
import mulesoftPlatform from "./templates/mulesoft-platform.json" with { type: "json" };
import mulesoftPlatformEu from "./templates/mulesoft-platform-eu.json" with { type: "json" };
import mulesoftRuntimeEu from "./templates/mulesoft-runtime-eu.json" with { type: "json" };
import mulesoftRuntimeUs from "./templates/mulesoft-runtime-us.json" with { type: "json" };
import newrelicEuUserKey from "./templates/newrelic-eu-user-key.json" with { type: "json" };
import newrelicJpUserKey from "./templates/newrelic-jp-user-key.json" with { type: "json" };
import newrelicUsUserKey from "./templates/newrelic-us-user-key.json" with { type: "json" };
import noaaCdo from "./templates/noaa-cdo.json" with { type: "json" };
import notionIntegration from "./templates/notion-integration.json" with { type: "json" };
import nws from "./templates/nws.json" with { type: "json" };
import oauth2 from "./templates/oauth2.json" with { type: "json" };
import oecd from "./templates/oecd.json" with { type: "json" };
import ogcFeatures from "./templates/ogc-features.json" with { type: "json" };
import okta from "./templates/okta.json" with { type: "json" };
import openMeteo from "./templates/open-meteo.json" with { type: "json" };
import openMeteoCustomer from "./templates/open-meteo-customer.json" with { type: "json" };
import openai from "./templates/openai.json" with { type: "json" };
import openaiUsage from "./templates/openai-usage.json" with { type: "json" };
import openalex from "./templates/openalex.json" with { type: "json" };
import openaq from "./templates/openaq.json" with { type: "json" };
import openfema from "./templates/openfema.json" with { type: "json" };
import openmetadata from "./templates/openmetadata.json" with { type: "json" };
import openrouter from "./templates/openrouter.json" with { type: "json" };
import opensearchBasic from "./templates/opensearch-basic.json" with { type: "json" };
import opensearchJwt from "./templates/opensearch-jwt.json" with { type: "json" };
import oracleFusion from "./templates/oracle-fusion.json" with { type: "json" };
import pagerdutyApiToken from "./templates/pagerduty-api-token.json" with { type: "json" };
import pagerdutyOauthToken from "./templates/pagerduty-oauth-token.json" with { type: "json" };
import pandadoc from "./templates/pandadoc.json" with { type: "json" };
import pineconeControl from "./templates/pinecone-control.json" with { type: "json" };
import pineconeIndex from "./templates/pinecone-index.json" with { type: "json" };
import pinterestAds from "./templates/pinterest-ads.json" with { type: "json" };
import pinterestAdsToken from "./templates/pinterest-ads-token.json" with { type: "json" };
import pipedrive from "./templates/pipedrive.json" with { type: "json" };
import pipedriveOauth from "./templates/pipedrive-oauth.json" with { type: "json" };
import plaid from "./templates/plaid.json" with { type: "json" };
import plaidProduction from "./templates/plaid-production.json" with { type: "json" };
import postgrestJwt from "./templates/postgrest-jwt.json" with { type: "json" };
import powerbi from "./templates/powerbi.json" with { type: "json" };
import prometheusBasic from "./templates/prometheus-basic.json" with { type: "json" };
import prometheusBearer from "./templates/prometheus-bearer.json" with { type: "json" };
import qdrant from "./templates/qdrant.json" with { type: "json" };
import qlikCloud from "./templates/qlik-cloud.json" with { type: "json" };
import qualtrics from "./templates/qualtrics.json" with { type: "json" };
import quickbooksOnline from "./templates/quickbooks-online.json" with { type: "json" };
import quickbooksOnlineSandbox from "./templates/quickbooks-online-sandbox.json" with {
  type: "json",
};
import recurly from "./templates/recurly.json" with { type: "json" };
import recurlyEu from "./templates/recurly-eu.json" with { type: "json" };
import redashQueryKey from "./templates/redash-query-key.json" with { type: "json" };
import redashUserKey from "./templates/redash-user-key.json" with { type: "json" };
import salesforce from "./templates/salesforce.json" with { type: "json" };
import salesforceData360 from "./templates/salesforce-data360.json" with { type: "json" };
import salesforceData360Token from "./templates/salesforce-data360-token.json" with {
  type: "json",
};
import salesforceMarketingCloud from "./templates/salesforce-marketing-cloud.json" with {
  type: "json",
};
import sanityPublishedReadToken from "./templates/sanity-published-read-token.json" with {
  type: "json",
};
import sapS4Hana from "./templates/sap-s4hana.json" with { type: "json" };
import secEdgar from "./templates/sec-edgar.json" with { type: "json" };
import segment from "./templates/segment.json" with { type: "json" };
import segmentEu from "./templates/segment-eu.json" with { type: "json" };
import sendgridApiKey from "./templates/sendgrid-api-key.json" with { type: "json" };
import sentryAuthToken from "./templates/sentry-auth-token.json" with { type: "json" };
import servicenowBasic from "./templates/servicenow-basic.json" with { type: "json" };
import servicenowOauthToken from "./templates/servicenow-oauth-token.json" with { type: "json" };
import shopify from "./templates/shopify.json" with { type: "json" };
import slackActions from "./templates/slack-actions.json" with { type: "json" };
import slackAudit from "./templates/slack-audit.json" with { type: "json" };
import slackAuditPublic from "./templates/slack-audit-public.json" with { type: "json" };
import slackBot from "./templates/slack-bot.json" with { type: "json" };
import slackCommands from "./templates/slack-commands.json" with { type: "json" };
import slackIncomingWebhook from "./templates/slack-incoming-webhook.json" with { type: "json" };
import slackInteractiveReports from "./templates/slack-interactive-reports.json" with {
  type: "json",
};
import slackInteractivity from "./templates/slack-interactivity.json" with { type: "json" };
import slackOpenidPublic from "./templates/slack-openid-public.json" with { type: "json" };
import slackScim from "./templates/slack-scim.json" with { type: "json" };
import slackStatus from "./templates/slack-status.json" with { type: "json" };
import slackUser from "./templates/slack-user.json" with { type: "json" };
import smartsheet from "./templates/smartsheet.json" with { type: "json" };
import smartsheetAu from "./templates/smartsheet-au.json" with { type: "json" };
import smartsheetEu from "./templates/smartsheet-eu.json" with { type: "json" };
import smartsheetOauth from "./templates/smartsheet-oauth.json" with { type: "json" };
import snowflakeOauthToken from "./templates/snowflake-oauth-token.json" with { type: "json" };
import snowflakePat from "./templates/snowflake-pat.json" with { type: "json" };
import socrata from "./templates/socrata.json" with { type: "json" };
import square from "./templates/square.json" with { type: "json" };
import squareSandbox from "./templates/square-sandbox.json" with { type: "json" };
import stacEarthSearch from "./templates/stac-earth-search.json" with { type: "json" };
import stacPlanetaryComputer from "./templates/stac-planetary-computer.json" with { type: "json" };
import stripe from "./templates/stripe.json" with { type: "json" };
import supabasePublishableKey from "./templates/supabase-publishable-key.json" with {
  type: "json",
};
import supabaseSecretKey from "./templates/supabase-secret-key.json" with { type: "json" };
import supabaseUserJwt from "./templates/supabase-user-jwt.json" with { type: "json" };
import surveymonkey from "./templates/surveymonkey.json" with { type: "json" };
import tableau from "./templates/tableau.json" with { type: "json" };
import terraformEnterpriseToken from "./templates/terraform-enterprise-token.json" with {
  type: "json",
};
import treasury from "./templates/treasury.json" with { type: "json" };
import trello from "./templates/trello.json" with { type: "json" };
import trinoBasic from "./templates/trino-basic.json" with { type: "json" };
import trinoBearer from "./templates/trino-bearer.json" with { type: "json" };
import twilioMessagingBasic from "./templates/twilio-messaging-basic.json" with { type: "json" };
import usaspending from "./templates/usaspending.json" with { type: "json" };
import usgs from "./templates/usgs.json" with { type: "json" };
import webexOauth from "./templates/webex-oauth.json" with { type: "json" };
import woocommerce from "./templates/woocommerce.json" with { type: "json" };
import workato from "./templates/workato.json" with { type: "json" };
import worldbank from "./templates/worldbank.json" with { type: "json" };
import xero from "./templates/xero.json" with { type: "json" };
import youtubeOauth from "./templates/youtube-oauth.json" with { type: "json" };
import zendeskOauth from "./templates/zendesk-oauth.json" with { type: "json" };
import zendeskToken from "./templates/zendesk-token.json" with { type: "json" };
import zoomAdminOauth from "./templates/zoom-admin-oauth.json" with { type: "json" };
import zoomOauth from "./templates/zoom-oauth.json" with { type: "json" };

const templateSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(1000),
  definition: definitionTemplateSchema,
});

/** Fail startup on invalid repository data, before an operator receives a partial template. */
export function loadCatalog(values: readonly unknown[]): CatalogTemplate[] {
  const ids = new Set<string>();
  return values.map((value) => {
    const parsed = templateSchema.safeParse(value);
    if (!parsed.success) throw new Error("Invalid catalog template schema");
    const template = parsed.data;
    if (ids.has(template.id)) throw new Error("Duplicate catalog template ID");
    ids.add(template.id);
    // A catalog is an incomplete form. Validate its supplied combinations using neutral defaults
    // for the definition ID and missing top-level setup, without adding those defaults to the form.
    const validation = validateDefinition(
      {
        id: "catalog-validation",
        displayName: template.name,
        ownership: "shared",
        apiHosts: ["https://catalog.example.invalid"],
        authentication: { method: "none" },
        audience: [],
        ...template.definition,
      },
      { siteIds: new Set() },
    );
    if (validation.errors.length) throw new Error(`Invalid catalog template: ${template.id}`);
    return template as CatalogTemplate;
  });
}

/** JSON defaults are copied into independent runtime definitions; no provider code executes. */
export const templates = loadCatalog([
  slackBot,
  slackUser,
  slackAudit,
  slackScim,
  slackStatus,
  github,
  jiraCloud,
  linearApiKey,
  linearOauth,
  jiraCloudOauth,
  anthropic,
  openai,
  mulesoftExchange,
  mulesoftPlatform,
  salesforce,
  airtable,
  notionIntegration,
  googleSheets,
  googleBigquery,
  microsoftGraph,
  databricksPat,
  databricksOauth,
  snowflakePat,
  snowflakeOauthToken,
  hubspotPrivate,
  hubspotOauth,
  fred,
  worldbank,
  stripe,
  slackCommands,
  slackActions,
  servicenowBasic,
  servicenowOauthToken,
  zendeskToken,
  zendeskOauth,
  mulesoftClientHeaders,
  mulesoftClientBasic,
  gitlab,
  asanaPat,
  asanaOauth,
  shopify,
  confluenceCloud,
  confluenceCloudOauth,
  githubOauth,
  datadogApiKeys,
  powerbi,
  box,
  mixpanelServiceAccount,
  googleDrive,
  googleCalendar,
  googleAnalytics,
  gemini,
  amplitudeProject,
  amplitudeDeveloperToken,
  usgs,
  smartsheet,
  smartsheetEu,
  smartsheetAu,
  smartsheetOauth,
  pagerdutyApiToken,
  pagerdutyOauthToken,
  looker,
  lookerOauth,
  monday,
  censusMetadata,
  censusData,
  sentryAuthToken,
  dbtCloud,
  dbtCloudDiscovery,
  dropbox,
  elasticsearchApiKey,
  elasticsearchBasic,
  opensearchBasic,
  opensearchJwt,
  clickhouse,
  grafana,
  fivetran,
  slackIncomingWebhook,
  airbyteCloud,
  assemblyaiUs,
  assemblyaiEu,
  deeplFree,
  deeplPro,
  segment,
  segmentEu,
  postgrestJwt,
  supabasePublishableKey,
  supabaseUserJwt,
  supabaseSecretKey,
  twilioMessagingBasic,
  sendgridApiKey,
  githubEvents,
  linearEvents,
  azureDevopsPat,
  azureDevopsOauth,
  brevoApiKey,
  intercom,
  intercomEu,
  intercomAu,
  pineconeControl,
  pineconeIndex,
  qdrant,
  trello,
  mulesoftMonitoring,
  eurostat,
  harvest,
  xero,
  cloudflare,
  fastly,
  metabaseApiKey,
  redashQueryKey,
  redashUserKey,
  mailchimp,
  quickbooksOnline,
  quickbooksOnlineSandbox,
  githubApp,
  klaviyo,
  googleSearchConsole,
  googleAdsOauth,
  googleAdsServiceAccount,
  docusignDemo,
  docusignProduction,
  pandadoc,
  okta,
  slackInteractivity,
  ckan,
  socrata,
  youtubeOauth,
  microsoftEntraReporting,
  linkedinMarketingOauth,
  nws,
  openMeteo,
  openMeteoCustomer,
  newrelicUsUserKey,
  newrelicEuUserKey,
  newrelicJpUserKey,
  pipedrive,
  pipedriveOauth,
  freshdesk,
  honeycombUsConfigurationKey,
  honeycombEuConfigurationKey,
  bls,
  eia,
  circleci,
  prometheusBasic,
  prometheusBearer,
  lokiBasic,
  lokiBearer,
  buildkite,
  dremioAccessToken,
  trinoBasic,
  trinoBearer,
  contentfulUsDeliveryToken,
  contentfulEuDeliveryToken,
  sanityPublishedReadToken,
  oecd,
  treasury,
  crossref,
  openalex,
  awsAthena,
  awsCostExplorer,
  argocdApiToken,
  hcpTerraformToken,
  terraformEnterpriseToken,
  ecb,
  noaaCdo,
  openfema,
  awsDynamodb,
  awsCloudwatchLogs,
  jiraSoftwareOauth,
  azureOpenaiEntra,
  azureOpenaiKey,
  bedrockApiKey,
  square,
  squareSandbox,
  chargebee,
  recurly,
  recurlyEu,
  mulesoftPlatformEu,
  mulesoftMonitoringEu,
  mulesoftRuntimeUs,
  mulesoftRuntimeEu,
  sapS4Hana,
  oracleFusion,
  googleCloudStorage,
  azureBlobStorage,
  jiraAdminEvents,
  azureDevopsEvents,
  cohere,
  mistral,
  huggingfaceHub,
  tableau,
  zoomOauth,
  zoomAdminOauth,
  webexOauth,
  slackAuditPublic,
  slackOpenidPublic,
  metaMarketing,
  slackInteractiveReports,
  pinterestAds,
  pinterestAdsToken,
  adobeAnalytics,
  marketo,
  metaMarketingProof,
  dockerHub,
  kubernetes,
  secEdgar,
  usaspending,
  amazonS3,
  bitbucketApiToken,
  bitbucketOauth,
  bamboohr,
  bigcommerce,
  woocommerce,
  figmaPat,
  figmaOauth,
  marketoCustomService,
  greenhouse,
  microsoftFabric,
  domo,
  arcgisFeatures,
  ogcFeatures,
  azureMonitorLogs,
  qlikCloud,
  openaiUsage,
  bedrockIam,
  anthropicUsage,
  gbfs,
  openaq,
  microsoftTeams,
  microsoftTeamsDelivery,
  microsoftPlanner,
  googleWorkspaceReports,
  awsGlue,
  awsRedshiftData,
  googleCloudMonitoringServiceAccount,
  googleCloudMonitoringOauth,
  workato,
  salesforceData360,
  salesforceData360Token,
  salesforceMarketingCloud,
  boomi,
  qualtrics,
  surveymonkey,
  microsoftDataverse,
  discord,
  mattermost,
  plaid,
  plaidProduction,
  groq,
  openrouter,
  dynamics365BusinessCentral,
  appStoreConnect,
  ebaySell,
  ebaySellOauth,
  collibra,
  atlan,
  datahub,
  openmetadata,
  stacEarthSearch,
  stacPlanetaryComputer,
  googleMerchantOauth,
  googleMerchantServiceAccount,
  googlePlayReporting,
  googleServiceAccount,
  apiKey,
  oauth2,
]);
