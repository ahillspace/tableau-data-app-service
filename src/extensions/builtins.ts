import { adobeAnalyticsProvider } from "./adobe-analytics/operations.ts";
import { airbyteProvider } from "./airbyte/operations.ts";
import { airtableProvider } from "./airtable/operations.ts";
import { amazonS3Provider } from "./amazon-s3/operations.ts";
import { amplitudeProvider } from "./amplitude/operations.ts";
import { anthropicProvider } from "./anthropic/operations.ts";
import { anthropicUsageProvider } from "./anthropic-usage/operations.ts";
import { appStoreConnectProvider } from "./app-store-connect/operations.ts";
import { arcgisfeaturesProvider } from "./arcgis-features/operations.ts";
import { argocdProvider } from "./argocd/operations.ts";
import { asanaProvider } from "./asana/operations.ts";
import { assemblyaiProvider } from "./assemblyai/operations.ts";
import { atlanProvider } from "./atlan/operations.ts";
import { athenaProvider } from "./aws-athena/operations.ts";
import { cloudWatchLogsProvider } from "./aws-cloudwatch-logs/operations.ts";
import { costExplorerProvider } from "./aws-cost-explorer/operations.ts";
import { dynamodbProvider } from "./aws-dynamodb/operations.ts";
import { awsglueProvider } from "./aws-glue/operations.ts";
import { awsredshiftdataProvider } from "./aws-redshift-data/operations.ts";
import { azureBlobStorageProvider } from "./azure-blob-storage/operations.ts";
import { azuredevopsProvider } from "./azure-devops/operations.ts";
import { azureMonitorLogsProvider } from "./azure-monitor-logs/operations.ts";
import { azureOpenaiProvider } from "./azure-openai/operations.ts";
import { bamboohrProvider } from "./bamboohr/operations.ts";
import { bedrockProvider } from "./bedrock/operations.ts";
import { bigcommerceProvider } from "./bigcommerce/operations.ts";
import { bitbucketProvider } from "./bitbucket/operations.ts";
import { blsProvider } from "./bls/operations.ts";
import { boomiProvider } from "./boomi/operations.ts";
import { boxProvider } from "./box/operations.ts";
import { brevoProvider } from "./brevo/operations.ts";
import { buildkiteProvider } from "./buildkite/operations.ts";
import { censusProvider } from "./census/operations.ts";
import { chargebeeProvider } from "./chargebee/operations.ts";
import { circleciProvider } from "./circleci/operations.ts";
import { ckanProvider } from "./ckan/operations.ts";
import { clickhouseProvider } from "./clickhouse/operations.ts";
import { cloudflareProvider } from "./cloudflare/operations.ts";
import { cohereProvider } from "./cohere/operations.ts";
import { collibraProvider } from "./collibra/operations.ts";
import { confluenceProvider } from "./confluence/operations.ts";
import { contentfulProvider } from "./contentful/operations.ts";
import { crossrefProvider } from "./crossref/operations.ts";
import { databricksProvider } from "./databricks/operations.ts";
import { datadogProvider } from "./datadog/operations.ts";
import { datahubProvider } from "./datahub/operations.ts";
import { dbtcloudProvider } from "./dbt-cloud/operations.ts";
import { deeplProvider } from "./deepl/operations.ts";
import { discordProvider } from "./discord/operations.ts";
import { dockerHubProvider } from "./docker-hub/operations.ts";
import { docusignProvider } from "./docusign/operations.ts";
import { domoProvider } from "./domo/operations.ts";
import { dremioProvider } from "./dremio/operations.ts";
import { dropboxProvider } from "./dropbox/operations.ts";
import { dynamics365BusinessCentralProvider } from "./dynamics365-business-central/operations.ts";
import { ebaySellProvider } from "./ebay-sell/operations.ts";
import { ecbProvider } from "./ecb/operations.ts";
import { eiaProvider } from "./eia/operations.ts";
import { elasticsearchProvider } from "./elasticsearch/operations.ts";
import { eurostatProvider } from "./eurostat/operations.ts";
import { fastlyProvider } from "./fastly/operations.ts";
import { figmaProvider } from "./figma/operations.ts";
import { fivetranProvider } from "./fivetran/operations.ts";
import { fredProvider } from "./fred/operations.ts";
import { freshdeskProvider } from "./freshdesk/operations.ts";
import { gbfsProvider } from "./gbfs/operations.ts";
import { geminiProvider } from "./gemini/operations.ts";
import { githubProvider } from "./github/operations.ts";
import { gitlabProvider } from "./gitlab/operations.ts";
import { googleProvider } from "./google/operations.ts";
import { googleAdsProvider } from "./google-ads/operations.ts";
import { googleCloudMonitoringProvider } from "./google-cloud-monitoring/operations.ts";
import { googleCloudStorageProvider } from "./google-cloud-storage/operations.ts";
import { googleMerchantProvider } from "./google-merchant/operations.ts";
import { googlePlayReportingProvider } from "./google-play-reporting/operations.ts";
import { googleWorkspaceReportsProvider } from "./google-workspace-reports/operations.ts";
import { grafanaProvider } from "./grafana/operations.ts";
import { greenhouseProvider } from "./greenhouse/operations.ts";
import { groqProvider } from "./groq/operations.ts";
import { harvestProvider } from "./harvest/operations.ts";
import { honeycombProvider } from "./honeycomb/operations.ts";
import { hubspotProvider } from "./hubspot/operations.ts";
import { huggingfacehubProvider } from "./huggingface-hub/operations.ts";
import { intercomProvider } from "./intercom/operations.ts";
import { jiraProvider } from "./jira/operations.ts";
import { klaviyoProvider } from "./klaviyo/operations.ts";
import { kubernetesProvider } from "./kubernetes/operations.ts";
import { linearProvider } from "./linear/operations.ts";
import { linkedinMarketingProvider } from "./linkedin-marketing/operations.ts";
import { lokiProvider } from "./loki/operations.ts";
import { lookerProvider } from "./looker/operations.ts";
import { mailchimpProvider } from "./mailchimp/operations.ts";
import { marketoProvider } from "./marketo/operations.ts";
import { mattermostProvider } from "./mattermost/operations.ts";
import { metamarketingProvider } from "./meta-marketing/operations.ts";
import { metabaseProvider } from "./metabase/operations.ts";
import { microsoftDataverseProvider } from "./microsoft-dataverse/operations.ts";
import { microsoftFabricProvider } from "./microsoft-fabric/operations.ts";
import { microsoftgraphProvider } from "./microsoft-graph/operations.ts";
import { microsoftPlannerProvider } from "./microsoft-planner/operations.ts";
import { microsoftTeamsProvider } from "./microsoft-teams/operations.ts";
import { mistralProvider } from "./mistral/operations.ts";
import { mixpanelProvider } from "./mixpanel/operations.ts";
import { mondayProvider } from "./monday/operations.ts";
import { mulesoftProvider } from "./mulesoft/operations.ts";
import { newrelicProvider } from "./newrelic/operations.ts";
import { noaacdoProvider } from "./noaa-cdo/operations.ts";
import { notionProvider } from "./notion/operations.ts";
import { nwsProvider } from "./nws/operations.ts";
import { oecdProvider } from "./oecd/operations.ts";
import { ogcfeaturesProvider } from "./ogc-features/operations.ts";
import { oktaProvider } from "./okta/operations.ts";
import { openmeteoProvider } from "./open-meteo/operations.ts";
import { openaiProvider } from "./openai/operations.ts";
import { openaiUsageProvider } from "./openai-usage/operations.ts";
import { openalexProvider } from "./openalex/operations.ts";
import { openaqProvider } from "./openaq/operations.ts";
import { openfemaProvider } from "./openfema/operations.ts";
import { openmetadataProvider } from "./openmetadata/operations.ts";
import { openrouterProvider } from "./openrouter/operations.ts";
import { opensearchProvider } from "./opensearch/operations.ts";
import { oraclefusionProvider } from "./oracle-fusion/operations.ts";
import { pagerdutyProvider } from "./pagerduty/operations.ts";
import { pandadocProvider } from "./pandadoc/operations.ts";
import { pineconeProvider } from "./pinecone/operations.ts";
import { pinterestadsProvider } from "./pinterest-ads/operations.ts";
import { pipedriveProvider } from "./pipedrive/operations.ts";
import { plaidProvider } from "./plaid/operations.ts";
import { postgrestProvider } from "./postgrest/operations.ts";
import { powerbiProvider } from "./powerbi/operations.ts";
import { prometheusProvider } from "./prometheus/operations.ts";
import type { ProviderPackage } from "./provider.ts";
import { qdrantProvider } from "./qdrant/operations.ts";
import { qlikCloudProvider } from "./qlik-cloud/operations.ts";
import { qualtricsProvider } from "./qualtrics/operations.ts";
import { quickBooksOnlineProvider } from "./quickbooks-online/operations.ts";
import { recurlyProvider } from "./recurly/operations.ts";
import { redashProvider } from "./redash/operations.ts";
import { salesforceProvider } from "./salesforce/operations.ts";
import { salesforceData360Provider } from "./salesforce-data360/operations.ts";
import { salesforceMarketingCloudProvider } from "./salesforce-marketing-cloud/operations.ts";
import { sanityProvider } from "./sanity/operations.ts";
import { saps4hanaProvider } from "./sap-s4hana/operations.ts";
import { searchConsoleProvider } from "./search-console/operations.ts";
import { secedgarProvider } from "./sec-edgar/operations.ts";
import { segmentProvider } from "./segment/operations.ts";
import { sendgridProvider } from "./sendgrid/operations.ts";
import { sentryProvider } from "./sentry/operations.ts";
import { servicenowProvider } from "./servicenow/operations.ts";
import { shopifyProvider } from "./shopify/operations.ts";
import { slackProvider } from "./slack/operations.ts";
import { smartsheetProvider } from "./smartsheet/operations.ts";
import { snowflakeProvider } from "./snowflake/operations.ts";
import { socrataProvider } from "./socrata/operations.ts";
import { squareProvider } from "./square/operations.ts";
import { stacProvider } from "./stac/operations.ts";
import { stripeProvider } from "./stripe/operations.ts";
import { surveymonkeyProvider } from "./surveymonkey/operations.ts";
import { tableauProvider } from "./tableau/operations.ts";
import { terraformProvider } from "./terraform/operations.ts";
import { treasuryProvider } from "./treasury/operations.ts";
import { trelloProvider } from "./trello/operations.ts";
import { trinoProvider } from "./trino/operations.ts";
import { twilioProvider } from "./twilio/operations.ts";
import { usaspendingProvider } from "./usaspending/operations.ts";
import { usgsProvider } from "./usgs/operations.ts";
import { webexProvider } from "./webex/operations.ts";
import { woocommerceProvider } from "./woocommerce/operations.ts";
import { workatoProvider } from "./workato/operations.ts";
import { worldbankProvider } from "./worldbank/operations.ts";
import { xeroProvider } from "./xero/operations.ts";
import { youtubeProvider } from "./youtube/operations.ts";
import { zendeskProvider } from "./zendesk/operations.ts";
import { zoomProvider } from "./zoom/operations.ts";

/** Public provider packages shipped in this release; deployments register private extensions separately. */
export const builtInProviders: readonly ProviderPackage[] = [
  googlePlayReportingProvider,
  googleMerchantProvider,
  stacProvider,
  atlanProvider,
  datahubProvider,
  openmetadataProvider,
  collibraProvider,
  ebaySellProvider,
  appStoreConnectProvider,
  dynamics365BusinessCentralProvider,
  openrouterProvider,
  groqProvider,
  plaidProvider,
  mattermostProvider,
  discordProvider,
  microsoftDataverseProvider,
  surveymonkeyProvider,
  qualtricsProvider,
  boomiProvider,
  salesforceMarketingCloudProvider,
  salesforceData360Provider,
  workatoProvider,
  googleCloudMonitoringProvider,
  awsredshiftdataProvider,
  awsglueProvider,
  googleWorkspaceReportsProvider,
  microsoftPlannerProvider,
  microsoftTeamsProvider,
  openaqProvider,
  gbfsProvider,
  anthropicUsageProvider,
  openaiUsageProvider,
  qlikCloudProvider,
  azureMonitorLogsProvider,
  ogcfeaturesProvider,
  arcgisfeaturesProvider,
  domoProvider,
  microsoftFabricProvider,
  greenhouseProvider,
  figmaProvider,
  woocommerceProvider,
  bigcommerceProvider,
  bamboohrProvider,
  bitbucketProvider,
  amazonS3Provider,
  usaspendingProvider,
  secedgarProvider,
  kubernetesProvider,
  dockerHubProvider,
  marketoProvider,
  adobeAnalyticsProvider,
  pinterestadsProvider,
  metamarketingProvider,
  webexProvider,
  zoomProvider,
  tableauProvider,
  huggingfacehubProvider,
  mistralProvider,
  cohereProvider,
  azureBlobStorageProvider,
  googleCloudStorageProvider,
  oraclefusionProvider,
  saps4hanaProvider,
  recurlyProvider,
  chargebeeProvider,
  squareProvider,
  bedrockProvider,
  azureOpenaiProvider,
  cloudWatchLogsProvider,
  dynamodbProvider,
  openfemaProvider,
  noaacdoProvider,
  ecbProvider,
  terraformProvider,
  argocdProvider,
  costExplorerProvider,
  athenaProvider,
  openalexProvider,
  crossrefProvider,
  treasuryProvider,
  oecdProvider,
  sanityProvider,
  contentfulProvider,
  trinoProvider,
  dremioProvider,
  buildkiteProvider,
  lokiProvider,
  prometheusProvider,
  circleciProvider,
  eiaProvider,
  blsProvider,
  honeycombProvider,
  freshdeskProvider,
  pipedriveProvider,
  newrelicProvider,
  openmeteoProvider,
  nwsProvider,
  linkedinMarketingProvider,
  youtubeProvider,
  socrataProvider,
  ckanProvider,
  oktaProvider,
  pandadocProvider,
  docusignProvider,
  googleAdsProvider,
  searchConsoleProvider,
  klaviyoProvider,
  quickBooksOnlineProvider,
  mailchimpProvider,
  redashProvider,
  metabaseProvider,
  fastlyProvider,
  cloudflareProvider,
  xeroProvider,
  harvestProvider,
  eurostatProvider,
  trelloProvider,
  qdrantProvider,
  pineconeProvider,
  intercomProvider,
  brevoProvider,
  azuredevopsProvider,
  sendgridProvider,
  twilioProvider,
  postgrestProvider,
  segmentProvider,
  deeplProvider,
  assemblyaiProvider,
  airbyteProvider,
  fivetranProvider,
  grafanaProvider,
  clickhouseProvider,
  opensearchProvider,
  elasticsearchProvider,
  dropboxProvider,
  dbtcloudProvider,
  sentryProvider,
  censusProvider,
  mondayProvider,
  lookerProvider,
  pagerdutyProvider,
  smartsheetProvider,
  usgsProvider,
  amplitudeProvider,
  geminiProvider,
  mixpanelProvider,
  boxProvider,
  powerbiProvider,
  datadogProvider,
  confluenceProvider,
  shopifyProvider,
  asanaProvider,
  gitlabProvider,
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
];
