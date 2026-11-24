# Mistral text, structured data and embeddings

The `mistralProvider` package uses the exact origin `https://api.mistral.ai` with an operator-supplied sealed Bearer API key in the `mistral` template.
It provides `mistral.chat.complete` at `/v1/chat/completions` and `mistral.embeddings.create` at `/v1/embeddings`.
These are native Mistral endpoints; the package does not substitute the separate OpenAI-compatibility `/openai/v1` route or use a subscription login.
Shared ownership uses the operator's key/budget, while a separately configured personal definition can hold a viewer-supplied key.
No OAuth scope, paid account action, live inference, key lookup or credential acquisition was performed for verification.

The [official OpenAPI](https://docs.mistral.ai/openapi.yaml), [chat reference](https://docs.mistral.ai/api/endpoint/chat) and [embedding reference](https://docs.mistral.ai/api/endpoint/embeddings) define the wire contracts.
For chat, an operator binding requires model and maxTokens, capped locally at 8,192.
Callers supply 1-32 system/user/assistant text messages, each at most 20,000 characters and at most 100,000 characters total; they cannot select a different model, raise the bound or supply tool-role messages.
The package sends max_tokens from the binding, n=1, stream=false and tool_choice=none, with no tool definitions, connectors, agents or external URLs in the request contract.
Character limits are not model token counts; the selected model's context and output limits still apply.
The app owns the supplied conversation history and privacy of any report text sent to the provider.

```ts
const result = await service.capability<{
  model:string;complete:boolean;usage:{prompt_tokens:number;completion_tokens:number;total_tokens:number};
  choices:{index:number;finish_reason:string;message?:{content?:unknown};messages?:unknown[]}[];
}>("mistral", "mistral.chat.complete", {
  messages:[{role:"user",content:"Extract the reported revenue: 43 million USD."}],
  responseFormat:{type:"json_schema",json_schema:{
    name:"report",strict:true,
    schema:{type:"object",properties:{revenue_million:{type:"number"},currency:{type:"string"}},
      required:["revenue_million","currency"],additionalProperties:false},
  }},
});
render(result.choices, result.usage, result.complete);
```

responseFormat defaults to text and optionally requests strict json_schema mode with a schema payload capped at 16,000 characters.
The [structured-output guide](https://docs.mistral.ai/inference/conversations/structured-output) describes model support and server-side schema behavior.
The package retains the original generated content and does not silently parse, repair or locally assert JSON-schema conformance.
Before using generated JSON as business data, check finish reason, parse it deliberately and validate the result against the app's intended schema.
complete means all returned choices stopped normally and contained no tool calls; it is not a factual correctness, non-refusal or schema-validation verdict.
Length/model-length/error/tool-call reasons remain observable and complete=false.
A normal stop can still contain refusal text, which is retained rather than classified from wording.

Native Mistral content may be a string, null or ordered typed chunks; native multi-message choices may use messages rather than a single message.
Both shapes, finish reasons and source model ID are retained, including provider model-alias resolution.
If unexpected tool-call data appears, it is returned only as inert metadata with complete=false; nothing is executed, followed, evaluated or recursively invoked.
Do not render generated text/chunks as trusted HTML or execute them as code/SQL just because the API returned them.
The operation makes exactly one upstream request and never turns a model response into another network call.
Usage retains prompt_tokens/completion_tokens/total_tokens and additional provider usage fields, keeping service-tier/cache details when supplied.
Those counts are not a dollar quote or a substitute for account billing records.

Embedding bindings require model and expected dimensions (up to 8,192), with optional requestOutputDimension for models that support that feature.
The request uses float encoding/output and only sends output_dimension when the operator explicitly enables it.
Inputs are 1-32 nonempty texts, at most 20,000 characters each and 100,000 characters total.
Each response must have exactly one distinct in-range index per input and a finite vector of the expected length.
Output is sorted by its validated original input index, so a reordered provider array cannot silently misassociate documents and vectors.
Use the same model/version/dimension and metric for stored and query vectors; changing model space normally requires rebuilding the index.
No model download, vector-store write, image/audio/file processing or remote embedding-provider selection is included.

For model discovery or optional SSE use the native SDK with the official endpoint and an explicitly chosen model/bound:

```ts
const response = await service.fetch("mistral", "/v1/chat/completions", {
  method:"POST",signal:cancelSignal,
  headers:{"Content-Type":"application/json"},
  body:JSON.stringify({model:operatorApprovedModel,max_tokens:256,
    messages:[{role:"user",content:"Summarize only the supplied report."}],
    stream:true,tool_choice:"none"}),
});
if (!response.ok) throw new Error(`Mistral HTTP ${response.status}`);
// Consume response.body as SSE, preserving event boundaries and [DONE]; abort via cancelSignal.
```

Native responses stream with manual redirects; no presigned inference URL is involved.
Named responses are decoded JSON capped at 8 MiB, with no retries or automatic inference continuation.
Fixtures verify bound request fields, structured wire format, ordered chunks/multi-message output, finish/usage preservation, vector indexes/dimensions and errors.
No real key, chargeable inference, model quality or live streaming claim is made by these tests.
