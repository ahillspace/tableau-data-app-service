# Amazon Bedrock Runtime inference

The `bedrock` package runs text conversations and counts input tokens for supported models through Amazon Bedrock Runtime.
Select `bedrock-api-key`, choose an authorized audience, and seal a Bedrock API key as the connection credential.
This API key is distinct from an AWS access key ID, secret access key and session token used for SigV4 reporting.
The template uses the documented HTTP Bearer credential and a regional `bedrock-runtime` endpoint.
Replace the key when it expires and grant only the IAM and model permissions the deployment needs. [Bedrock API keys](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html)

Bind a region and model ID for each operation.
The supported entry regions are us-east-1, us-east-2, us-west-2, eu-west-1, eu-central-1 and ap-southeast-2.
Configure the matching exact regional host on the definition.
The model or inference profile must exist and be accessible from that region.
A regional entry endpoint can still route inference across regions when the operator selects a cross-region inference profile. [Bedrock Converse API](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html)

For example, configure `bedrock.converse` with `{"region":"us-east-1","modelId":"us.anthropic.claude-sonnet-4-6","maxOutputTokens":1024}` after verifying the profile is available to your account.
A pinned guardrail can be set in the same options with `guardrailIdentifier` and a numeric published `guardrailVersion`.
The model and guardrail remain operator selections on the named operation.
Native routing uses the broader authority of the underlying IAM principal.

```ts
const result = await service.capability("bedrock-reports", "bedrock.converse", {
  system: "Describe only what the data supports.",
  messages: [{ role: "user", text: "Subscriptions rose from 60 to 72. Report the change." }],
  maxTokens: 128,
});
```

The package returns ordered content, stop reason, token usage and latency.
Check the stop reason for truncation or guardrail intervention.
The client supplies conversation history on each call and can request a smaller output limit.
Each inference call can incur charges and is sent once, with no automatic retry or follow-up call.
The text contract supports model analysis and code generation without executing model actions. [Converse inference](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html)

Use `bedrock.tokens.count` with the same messages and optional system prompt to call Runtime CountTokens with a Converse input.
Support varies by model and region.
Some cross-region-only Claude models require a separate Mantle token-count endpoint.
A Runtime rejection is returned to the caller and does not trigger inference or a request to another service.
The result counts input tokens and does not predict output charges. [Bedrock token counting](https://docs.aws.amazon.com/bedrock/latest/userguide/count-tokens.html)

For IAM access, choose `bedrock-iam`, select your own region and model ID and set the exact matching regional Bedrock Runtime host.
Enter the access key ID, secret access key and, for temporary credentials, both the STS token and its actual expiry.
The model and region on each named binding must match that credential placement.
Native callers can use the same exact model path and the two supported JSON POST actions.
The signer supplies the host, content type, signed date and session token and hashes the exact body, up to 1 MiB.
The saved model accepts simple model or inference profile IDs, including a numeric version suffix.
For longer model ARNs or a streaming API use a definition designed for that endpoint.
The AWS IAM policy, model entitlements, guardrails and chosen inference profile determine effective authority and charges.
Expired session credentials require explicit rotation.
[Bedrock Runtime model and signing metadata](https://raw.githubusercontent.com/boto/botocore/develop/botocore/data/bedrock-runtime/2023-09-30/service-2.json)

The package tests use synthetic data for both operations and their failure responses.
No tenant model calls were made during verification.
