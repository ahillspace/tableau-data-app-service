# Amazon DynamoDB projected reporting

`dynamodbProvider` from `src/extensions/aws-dynamodb/operations.ts` exposes `aws-dynamodb.table.get`, `aws-dynamodb.items.get` and `aws-dynamodb.items.query`.
The `aws-dynamodb` template uses shared static AWS credentials and SigV4 service `dynamodb`.
There are no writes, Scan, PartiQL, exports, stream consumers or arbitrary expressions.

## Fixed data boundary

Bind one table, one string partition key/value and an explicit top-level attribute projection in operator options:

```json
{
  "region": "us-east-1",
  "tableName": "reports",
  "partitionKey": { "name": "tenant", "value": "customer" },
  "sortKey": { "name": "report" },
  "projection": ["tenant", "report", "amount", "details"]
}
```

The template's exact host is `https://dynamodb.us-east-1.amazonaws.com`.
Change the definition host, SigV4 region and operation region together when choosing another supported commercial region.
The initial subset is `us-east-1`, `us-east-2`, `us-west-1`, `us-west-2`, `eu-west-1` and `eu-central-1`.
FIPS, dual-stack, local emulators, China, GovCloud and arbitrary endpoints are outside the initial named contract.
The outbound router's exact host allowlist and shared signing checks reject mismatched host/service/region.
Credentials belong to the intended AWS account; callers cannot supply table ARNs, account IDs, signing headers or session tokens.
Table names are literal names in the signed identity's account/region, with no cross-account ARN lookup.
Seal credentials using the shared AWS custody flow, including actual expiry/session token for temporary credentials.
This package does not assume roles, refresh credentials or read workstation environment credentials.

An optional `index` has `name`, `partitionKey` and optional `sortKey` with the same shapes.
An index must retain the exact table partition-key name/value; an index spanning other partition boundaries is rejected during installation.
It can use a different string sort key for the same tenant/reporting partition.
`items.query` selects that fixed index when present; callers cannot switch indexes or partition values.
All configured table/index key names must appear in the projection so returned items and continuation keys remain within explicit operator-visible fields.
GetItem always addresses the base table, while Query addresses the configured table or index.
The initial key contract supports string keys only; numeric/binary keys and indexes with different partition keys require a separately reviewed native integration.

## Requests, values and pagination

`table.get` uses [DescribeTable](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_DescribeTable.html) and returns selected identity, key/schema, table/index status and size/count metadata.
It omits encryption keys, resource policies, replicas and endpoint/configuration data.
Provider ItemCount/TableSizeBytes and index counts are approximate metadata updated periodically, not fresh transactional dashboard counts.

`items.get` uses [GetItem](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_GetItem.html) with the fixed partition and a caller sort-key value exactly when a table sort key is configured.
A missing item is `{ "found": false }`, not an invented empty business row.
`consistentRead` explicitly selects base-table strong consistency when needed; false is the default.

`items.query` uses [Query](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_Query.html) with a generated key condition and reserved-name-safe projection aliases.
Optional sort conditions are typed EQ/LT/LE/GT/GE/BETWEEN/BEGINS_WITH values; caller expression text, filter expressions and projection overrides are rejected.
An index query always uses eventual consistency in this initial contract, including local indexes that could otherwise support strong consistency.
A page evaluates at most `limit` from 1 to 1,000 items, and the provider can stop earlier at its 1 MiB boundary.
Projection does not reduce the underlying read-capacity charge.
Count/ScannedCount describe the provider page, not total partition cardinality.

Native AttributeValue S/N/BOOL/NULL/SS/NS/M/L structures are preserved, including nested maps/lists, sets and decimal number strings.
Numbers are not converted to JavaScript floats, sets are not collapsed and null is not rewritten as an empty value.
Binary B/BS attributes are outside the projected result contract and fail explicitly if selected; exclude them or use a native integration designed for binary data.
Only configured top-level attributes survive output parsing, including when upstream returns extra fields.
Selecting a nested map/list authorizes that entire selected value; this is not recursive PII redaction.
Returned items must prove the configured string partition value.
Oversized nesting is rejected before recursive schema validation.

Continue using native `LastEvaluatedKey` with the same options, sort condition and connection.
It contains only the configured table/index string key names and must match the fixed partition before a request is sent.
A missing or empty provider key ends pagination; repeated identical keys fail rather than loop.
No business total, snapshot, automatic pagination or retry is supplied.
Reads consume DynamoDB capacity and can incur charges even though these operations never modify data.

## IAM, protocol and verification

Grant only `dynamodb:DescribeTable`, `dynamodb:GetItem` and/or `dynamodb:Query` needed by installed operations on the intended table and applicable index ARNs.
Use IAM `dynamodb:LeadingKeys` and attribute restrictions where applicable to reinforce the fixed partition/projection, following [fine-grained access documentation](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/specifying-conditions.html).
Metadata permissions need separate applicable resource/condition rules rather than blindly inheriting item-only conditions.
Do not use a broad DynamoDB full-access policy to make reporting work.
Native routing remains limited by IAM rather than by the named-operation options.

The official [low-level protocol](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Programming.LowLevelAPI.html) and [AWS SDK model](https://github.com/boto/botocore/blob/develop/botocore/data/dynamodb/2012-08-10/service-2.json) specify API version `2012-08-10`, JSON 1.0, POST `/`, content type `application/x-amz-json-1.0` and target prefix `DynamoDB_20120810`.
The shared signer signs the exact body and headers using service `dynamodb` and the bound region.
Response JSON is bounded to 8 MiB.
HTTP429 and modeled HTTP400 throughput/request-limit/throttling errors fail explicitly without replay or raw AWS message text.

`node --test test/aws-dynamodb.test.ts` checks templates/discovery, generated requests, lossless values, projection, same-partition indexes, continuation boundaries, missing items, malformed data and throttles with synthetic responses.
Shared signing/custody/router tests separately verify AWS credentials and signatures.
No live table, capacity charge, account or write was used.
