# Azure OpenAI deployment inference

Use the `azure-openai` package to generate a response or embed text using a deployment in your Azure resource.
A binding selects the resource and deployment by name.
The Responses API can use a Codex-model deployment where Microsoft offers that model and your resource has access.
The deployment name may differ from the underlying model ID, and inference uses the resource's Azure quota and billing. [Microsoft Responses API](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/responses)

## Connect and bind

Start with `azure-openai-key` for a sealed resource API key or `azure-openai-entra` for an application service principal.
Replace the placeholder base with your exact resource base, for example `https://YOUR-RESOURCE.openai.azure.com/openai/v1`.
For Entra, configure the tenant and application, assign an inference role such as Cognitive Services OpenAI User at the appropriate Azure resource, seal the application secret, and authorize the machine connection.
The template requests `https://ai.azure.com/.default` and the service renews expiring access tokens through the configured client-credentials exchange.
The key template sends the key in an Authorization bearer header, as used by the v1 OpenAI client.
Microsoft's generally available v1 resource endpoint needs no date-based api-version query parameter. [v1 API lifecycle](https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle) [Azure inference roles](https://learn.microsoft.com/en-us/azure/role-based-access-control/built-in-roles/ai-machine-learning)

Attach the operations individually, using their actual deployment names.
For example, use `{"resourceName":"reports","deployment":"approved-coding-deployment","maxOutputTokens":2048}` for `azure-openai.responses.create`.
For `azure-openai.embeddings.create`, use `resourceName` and the name of the embeddings deployment.
The selected hostname must also match the definition's allowlist.
The package targets public Azure OpenAI resource endpoints.
Azure sovereignty clouds and Foundry project endpoints require separate endpoint contracts.

## Use from a Data App

```ts
const response = await service.capability("azure-models", "azure-openai.responses.create", {
  input: "Describe the revenue change in the following two records: Q1 120, Q2 140.",
  max_output_tokens: 256,
});
```

Read the returned status, ordered output items, refusals, incomplete details and token usage before displaying a result.
The operation sends one synchronous request with storage disabled and supports a per-call output cap up to the bound ceiling.
Structured output is available on deployments that support the requested schema.
Azure may apply filtering and usage controls independently.
The endpoint does not execute generated code or run tools.

Embeddings accept one string or up to 128 texts and an optional output dimension supported by the deployment.
Join responses to inputs by the returned index.
The package verifies that every input has exactly one index and every vector has the expected size. [Azure embeddings](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/embeddings)

A 429 or provider failure reaches the caller after one attempt.
An interrupted generation can consume tokens.
The test suite uses synthetic Responses and embedding results.
It makes no billed deployment calls.
