# Jobs

A Job is durable work that runs in a worker and can outlive the page that started it.
The Jobs component owns submission, the queue, execution, external task waits, callbacks, results and retention.
Identity owns [service admission](identity.md#service-admission) for the person submitting the Job.
Shared types are in [contracts](contracts.md).

## Handlers

A Job handler is code registered under a name unique across the installation.
A handler declares its accepted definitions with the required `appliesTo(definition)` predicate, how its input is validated, whether an attempt may be replayed (`retrySafe`), any retries for settled failures, and any limits lower than the installation's.
The predicate is checked both at new admission and immediately before each execution or resumed poll against the current definition.
A definition that no longer matches ends the Job with `invalid-request` without invoking the handler.
Existing custom handlers must add `appliesTo`; a provider-independent handler can explicitly return `true`.
The catalog supplies no executable handlers; an installation has none until an explicit code extension registers one.
A Data App submits a Job by handler name and the definition it runs against, which must satisfy the handler registration's explicit applicability contract; it cannot submit code.

## Admission

`POST /v1/jobs` takes a handler name, the ID of the definition the Job runs against, input and a submission key chosen by the app.

- The caller needs current service admission even for a repeated submission.
  A new Job also requires a successful checkout of the definition.
- An unknown handler is refused with `handler-not-found`, and an inapplicable definition with `invalid-request`.
- Input larger than the input cap, 100 MiB by default, is refused with `input-too-large`.
- JSON integers whose value changes during parsing are refused with `invalid-request` and the field rule `integer:lossless`.
  Use a quoted decimal string for an integer that cannot be represented exactly.
- The submission key is printable ASCII of 1 to 200 characters, unique per owner identity and handler.
  A second submission with the same key returns the existing Job if the definition and input match, and `submission-key-conflict` if either differs.
  Inputs are compared by a SHA-256 hash of their canonical JSON.
- A new Job answers 201 and a repeated submission answers 200, both with `{ job, created }`.
  The Job row is committed before the response is sent.

## Queue and execution

The Jobs table is the only queue.
Workers claim due Jobs with `FOR UPDATE SKIP LOCKED`, set a 30-second lease, and renew it every 10 seconds while running.
Each worker runs up to `WORKER_CONCURRENCY` Jobs at once, four by default.
Each attempt has at most one lease renewal in progress.
Shutdown waits for any outstanding renewal before the database pool closes.

A handler receives its input, the callback body when it resumes (`resume`), the attempt number, the durable external task ID from an earlier wait (`externalTaskId`), a checkout function for its definition bound to the owner's identity, a protocol fetch, a progress reporter, a callback issuer and an abort signal.
The owner is fixed at submission.
The worker checks that owner's current service admission and connection on each claimed attempt, including retries and external task polls.
It checks admission again for credential checkout and handler fetches, even after the viewer closes the page.
If the owner disconnects, checkout fails with `not-connected`.

Loss of admission or site trust fails the Job with `admission-denied` or `site-not-trusted` without retry.
If the check is temporarily unavailable, the worker retries only within the handler's declared retry limits and the Job's original deadline.
Once the handler has started, an uncertain outcome also requires `retrySafe` for replay.
Requests already sent can finish, and a failed admission check cannot settle a previously dispatched task.
A handler that catches a definitive denial of the owner's service admission or site trust cannot replace that denial with its returned step, including after the deadline abort signal.

The runtime cap, 24 hours by default, runs from first start and includes waits and retries; nothing resets it.
Retry backoff is the handler's `backoffSeconds` doubled for each further attempt.

## External tasks

A handler that starts work elsewhere asks for a callback, which returns a URL and a single-use verifier, gives both to the external system, and returns a wait with the external task ID.
The Job moves to `waiting`, releases its worker slot and stores the task ID.
The external system calls `POST /v1/jobs/callbacks/{jobId}` with the verifier as the `Tableau-Service-Authorization` bearer.
A verified callback is answered with 202 and moves the Job back to `queued`, and the handler receives the callback body as `resume`.
Callback JSON applies the same integer validation as submission input.
A rejected callback leaves the verifier available for a corrected body.
A callback that arrives while the Job is still running or queued is kept and takes effect once the wait is recorded.
The callback verifier permits recording the response independently of the owner's access.
Resuming the handler still requires current admission.
A waiting Job can also set a time to check status itself.

## States

| State | Meaning |
| --- | --- |
| `queued` | Admitted and due to run. |
| `running` | Claimed by a worker. |
| `waiting` | Waiting on an external task. |
| `succeeded`, `failed`, `cancelled` | Finished. |
| `interrupted` | An attempt stopped during shutdown or its lease expired, and the provider may have acted. |

An attempt ends either settled or uncertain.
It is settled when the handler returns: success, a failure it reports, a cancel or a wait.
It is uncertain when the handler throws, when its worker stops or loses its lease mid-run, or when it runs past its deadline, because the provider may have acted on a request whose answer was lost.

- A settled failure is retried only when the handler declares retries, with the backoff and retry count it declares.
- An uncertain attempt is replayed only when the handler declares replay safe (`retrySafe`); otherwise the Job ends `failed` or `interrupted`.
  A thrown failure is replayed when the handler declares both retries and replay safe; an attempt whose handler settled after a local shutdown abort can be replayed when it declares replay safe.
  Lease recovery marks the Job `interrupted`, or `cancelled` if a cancellation was recorded, and never replays the attempt.
- A handler-confirmed failure that commits as a failure or retry settles the earlier external task.
  Its durable `externalTaskId` and callback `resume` input remain available to the next attempt, but the settled task is no longer cancelled remotely or reported as outstanding if a later entry is denied.
  Admission-only retries retain the outstanding task; a new wait establishes outstanding work again.
- Once any attempt was uncertain, the Job's `remoteEffectsUnknown` stays true for every ending except `succeeded`, so a later settled attempt never hides an earlier one.
  A remote cancel that the handler confirms clears only the uncertainty of the external task it stopped.

For this upgrade, stop API replicas and workers, run the normal `migrate` role, then restart the matching binaries.
The migration records task settlement separately from the durable task ID.
Existing rows have no recorded settlement evidence, so their task IDs remain conservatively outstanding until a handler confirms settlement.

A Job's next state is committed under a lock on its row, and the time, the deadline, the claim and any cancel are read after that lock is held.
At that commit a recorded cancel comes first, then the deadline, then the attempt's own outcome.
An attempt that commits at or after its deadline is not published as a success; it ends `failed` with `runtime-exceeded` and `remoteEffectsUnknown`, and its finish time is the time of that commit.
A failure that commits after its deadline ends as the handler reported it and is not retried, including when the handler returns that failure after its deadline abort signal.

## Cancellation

Cancelling a queued or waiting Job ends it.
Cancelling a running Job aborts its signal; the Job ends as `cancelled` when the handler returns, and reports whether remote effects are unknown.
A cancel recorded before the attempt's commit wins over whatever the attempt returned: a success is discarded and reports unknown remote effects, and a failure is neither retried nor replayed and keeps its uncertainty.
An attempt stopped by its worker shutting down, or recovered after its lease expired, ends `cancelled` with unknown remote effects when a cancel was recorded before that transition locks its row, rather than being interrupted or replayed.
A handler may implement remote cancel for its external task, which is given 10 seconds.
Its result must be `{ kind: "confirmed-stopped" }` only when the provider conclusively confirms that task is terminal and stopped.
Returning `{ kind: "requested" }` or no value acknowledges dispatch only and leaves remote effects unknown.
Conclusive task cancellation never clears independent uncertainty from prior work, an uncertain attempt or a successful result discarded by cancellation.
On shutdown, the worker stops claiming Jobs and gives running attempts ten seconds to finish before it signals them to abort.
A running handler must settle within ten seconds of its abort signal.
If it does not, the worker process exits unsuccessfully without releasing any occupied slot or publishing a replacement attempt.
This stops every sibling attempt in that process and leaves the unfinished claims for lease recovery.
If the database reports that the worker no longer owns the lease, the worker aborts that attempt.
A database error during lease renewal terminates the worker unsuccessfully.
An independent host watchdog must also terminate a worker whose event loop cannot answer health probes, as described in [running](running.md#worker-supervision).

## Results and retention

A result larger than the result cap, 100 MiB by default, fails the Job with `result-too-large`, and a result that is not JSON representable in PostgreSQL JSONB fails it with `result-invalid`.
JSON strings and object keys must not contain NUL characters or unpaired UTF-16 surrogates.
Either is still a success at the commit: a recorded cancel or a passed deadline takes precedence over the rejection, as for any other success.
Results are kept for seven days and finished-Job records for thirty days after the Job finishes, both configurable.
A finished-Job record outlives its result so a repeated submission key still returns the original Job, and a late reader is told `result-expired`.
Workers delete expired results and records in batches of 500 every minute.

## Reading Jobs

The owner reads and lists their own Jobs from any Data App.
An admitted owner with a valid session can still read retained results after disconnecting from the provider.
Reading a result of an unfinished Job returns `job-not-finished`, and of a Job that finished without one returns `job-has-no-result`.
Operators can list and cancel any Job.
Owner and operator lists sort newest first by creation time and Job ID, with up to 1,000 records per page.
Pass the last returned Job's ID as `before` to read the next page, keeping other filters unchanged.
The cursor Job must still be retained and visible to the caller; an invalid or expired cursor is rejected as `invalid-request`.

## Failure and recovery

| Failure | Behavior |
| --- | --- |
| Worker crash | Leases expire; running Jobs become `cancelled` when a cancel was recorded, otherwise `interrupted`, without automatic replay. |
| Database unavailable at admission | Admission fails; no Job is reported as accepted. |
| Callback for an unknown or finished Job | `job-callback-invalid` with status 404, logged. |
| Callback with the wrong verifier | `job-callback-invalid` with status 401, logged. |

## Extension

A new handler is a JobHandlerDefinition added through the explicit code extension registry.
