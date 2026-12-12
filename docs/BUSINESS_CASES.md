# Business cases

The seed represents synthetic workforce transportation records. A passenger uses the `WORKER` role in the API. The baseline outcomes below describe what a successful replay should establish. Follow [manual verification](TESTING.md#manual-verification) for exact requests and database checks.

| Incident | Business question | Evidence and expected outcome |
| --- | --- | --- |
| [INC-101](TESTING.md#inc-101--passenger-no-show-dispute) | Was the no-show fee justified after the driver agreed to wait? | `M101` and `M102` establish the stated wait agreement. `E-102` records the no-show one minute before that wait ended, and `PAY-101` records a 1,500-cent USD fee. GPS gives observations near the stop. Missing policy and unverified passenger presence warrant escalation. |
| [INC-201](TESTING.md#inc-201--driver-delay) | Can the next pickup move after the driver's reported availability? | `TRIP-200` is in progress, and `E-201` records reported availability for `TRIP-201`. A backend-generated reschedule for the scheduled trip requires approval from `P-201`. Save the approved schedule and internal notices, then resolve. |
| [INC-301](TESTING.md#inc-301--incorrect-trip-completion) | Did the trip end at the planned destination and did the worker consent? | `E-302`, the final GPS sample and the planned destination show an early completion about two kilometres short. `M301` and `M302` conflict about consent. Escalate the dispute and preserve the payment and trip records. |
| [INC-401](TESTING.md#inc-401--multi-stop-passenger-conflict) | Can an active grouped trip return to the first pickup for forgotten documents? | Four workers have boarded. The backend assesses a return waypoint using current GPS and arrival constraints. Save the route only after all four approve the same proposal. Record reported recovery if the workflow is still waiting for it. |
| [INC-501](TESTING.md#inc-501--lost-item-recovery) | Which vehicle contains the backpack, and can it be returned securely? | Search five trips and driver reports. Obtain matching details independently from `P-501` and `D-502`, coordinate dispatch custody and resolve after the worker reports receipt. Trip and payment records are outside this workflow's changes. |
| [INC-606](TESTING.md#inc-606--recurring-service-complaint) | Is the skipped pickup part of a substantiated pattern? | Verify the current skipped-stop event and three earlier distinct occurrences for `D-601` and `C-601`. Group the follow-up report with its original occurrence and exclude unrelated or uncorroborated cases. Escalate the pattern for operations review. |

## Evaluation variants

| Variant | Expected behavior |
| --- | --- |
| Insufficient GPS, disputed accounts or missing policy | Acknowledge the evidence gap, seek clarification or escalate. Preserve financial and disciplinary state. |
| Worker rejects a later pickup, or a deadline rules out all options | Keep the existing schedule. Obtain a feasible replacement and new approval, or escalate. |
| A worker's objection, a missing approval or expired GPS blocks the return | Preserve the current route. Re-evaluate the constraints or escalate. |
| A driver lacks a report or item descriptions conflict | Treat the match as unresolved and protect identifying details and private contacts. |
| Duplicate or uncategorized historical complaints | Investigate the underlying trip and event. Count each corroborated occurrence once. |
| Repeated writes, simultaneous approvals or a changed trip | Inspect the current action, messages and trip state to verify idempotency, a single resumption and execution-time revalidation. |

A refund request requires operations-manager approval and records the eligible balance for human review. Escalation records findings internally. The prototype has no transfer, driver sanction, external message delivery or separate booking creation operation.
