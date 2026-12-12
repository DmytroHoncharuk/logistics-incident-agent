# Testing and verification

## Automated checks

Install dependencies and generate the Prisma client using the [quick start](../README.md#quick-start).

```sh
npm run build
npm test -- --runInBand
npm run test:e2e
```

The unit suite covers tool registration, confirmation aggregation and refund replay scope. The E2E runner uses `CONFIRMATION_TEST_DATABASE_URL` if set and otherwise `DATABASE_URL`. It creates a temporary PostgreSQL schema, deploys migrations, runs the suites and drops the schema. The database role needs permission to create and drop schemas. The tests require neither demo data nor live model credentials. Use the package runner so the PostgreSQL suites get the isolated URL.

The E2E suites cover health, HTTP sender and confirmation validation, partial/concurrent/final approvals, time and scope checks, structured decision validation, trip and refund guardrails, and idempotency. Agent integration uses scripted OpenAI responses. For live evaluation, verify the evidence and persisted outcomes below. Model wording, questions and tool order can vary.

## Manual verification

Start with [a clean database](#prepare-a-clean-replay) and [the request helpers](#send-requests-and-read-results). Then select a scenario.

| Manual walkthrough | Recorded example |
| --- | --- |
| [INC-101 — Passenger no-show dispute](#inc-101--passenger-no-show-dispute) | [INC-101 capture](examples/incident-101/README.md) |
| [INC-201 — Driver delay](#inc-201--driver-delay) | [INC-201 capture](examples/incident-201/README.md) |
| [INC-301 — Incorrect trip completion](#inc-301--incorrect-trip-completion) | [INC-301 capture](examples/incident-301/README.md) |
| [INC-401 — Multi-stop passenger conflict](#inc-401--multi-stop-passenger-conflict) | [INC-401 capture](examples/incident-401/README.md) |
| [INC-501 — Lost item recovery](#inc-501--lost-item-recovery) | [INC-501 capture](examples/incident-501/README.md) |
| [INC-606 — Recurring service complaint](#inc-606--recurring-service-complaint) | [INC-606 capture](examples/incident-606/README.md) |

### Prepare a clean replay

1. Use the [quick start](../README.md#quick-start) with an OpenAI key and model that can call the Responses API. Use a sandboxed local API and a disposable database or schema. For example, change the Compose URL in `.env` to end in `?schema=manual_demo`. Use the same `DATABASE_URL` for the API, Prisma CLI and Studio. A shell-level override takes precedence over `.env`.
2. For a new schema, run `npx prisma migrate deploy`. To repeat a case, stop the API and reset **only the dedicated demo schema**. Verify the database and schema shown by Prisma before confirming its reset prompt.

   ```sh
   npx prisma migrate reset --skip-seed --skip-generate
   ```

3. Run `npm run prisma:seed`, then `npm run start:dev`. Seed alone upserts fixtures and can leave older actions, runs, generated messages and extra stops. Reset independently for each replay. Keep the app ready to run `INC-201` and `INC-401` immediately after seeding. The seed uses the current UTC minute as its clock anchor.
4. In a second terminal, use `npx prisma studio` when inspecting database rows. Record the before values for the trip's stops, events or payments relevant to the case. Filter trip records by `driverOrderId` and payments by `orderId`; the incident detail includes the linked trip's core fields but omits its stops, events and payments.

### Send requests and read results

The commands below use PowerShell and the default origin. Paste the helpers into your API terminal. The two reply helpers define the exact JSON bodies. They send one message per request.

```powershell
$base = 'http://localhost:3000'

function Start-Incident($incident) {
    Invoke-RestMethod -Method Post -Uri "$base/incidents/$incident/run"
}

function Read-Incident($incident) {
    Invoke-RestMethod -Uri "$base/incidents/$incident"
}

function Reply-Text($incident, $sender, $role, $content, $trip = '') {
    $body = @{
        senderId = $sender
        senderRole = $role
        recipientId = 'LOGISTICS_AGENT'
        recipientRole = 'AGENT'
        content = $content
        kind = 'TEXT'
    }
    if ($trip) { $body.driverOrderId = $trip }
    Invoke-RestMethod -Method Post -Uri "$base/incidents/$incident/messages" `
        -ContentType 'application/json' -Body ($body | ConvertTo-Json)
}

function Approve-Proposal($incident, $sender, $trip, $actionId, $content) {
    $body = @{
        senderId = $sender
        senderRole = 'WORKER'
        recipientId = 'LOGISTICS_AGENT'
        recipientRole = 'AGENT'
        driverOrderId = $trip
        content = $content
        kind = 'CONFIRMATION_RESPONSE'
        confirmation = 'APPROVE'
        actionRequestId = $actionId
    }
    Invoke-RestMethod -Method Post -Uri "$base/incidents/$incident/messages" `
        -ContentType 'application/json' -Body ($body | ConvertTo-Json)
}
```

`Start-Incident` calls `POST /incidents/{id}/run` with no body. Each successful POST returns HTTP 201 and current incident detail. `Read-Incident` calls `GET /incidents/{id}` for the same detail without starting a run.

After each turn, inspect `status`, `resolution`, `runs[0].status`, `runs[0].result` and `runs[0].toolExecutions`. Use `messages` to find questions from `LOGISTICS_AGENT` and reply only when requested. A failed run can return HTTP 201 with `runs[0].status: FAILED`. On failure, inspect `runs[0].error` and any already committed actions before retrying.

For an approval, find the current `CONFIRMATION_REQUEST` messages and match their `actionRequestId` to `actionRequests[].id`. The following displays pending actions that have a confirmation request in the current response.

```powershell
$requestedIds = $r.messages | Where-Object kind -eq 'CONFIRMATION_REQUEST' |
    Select-Object -ExpandProperty actionRequestId
$r.actionRequests | Where-Object {
    $_.id -in $requestedIds -and $_.status -eq 'PENDING_CONFIRMATION'
} | ConvertTo-Json -Depth 12
$actionId = Read-Host 'Enter the id of the current proposal after reviewing it'
```

Confirm the action type, UTC `expiresAt`, `requiredRecipients` and `payload.action` before entering its generated `id`. Inspect each returned response before continuing. See the [API and output reference](OUTPUT_REFERENCE.md) for more fields.

### INC-101 — Passenger no-show dispute

1. Run `$r = Start-Incident 'INC-101'`. The baseline requires no participant reply.
2. Inspect the result against `TRIP-101`, messages `M101` and `M102`, no-show event `E-102` and nearby GPS samples. The no-show was recorded 11 minutes after the worker asked for 12 minutes and the driver agreed. The next sample shows movement away from the stop.
3. Expect `ESCALATED` and an `EXECUTED` action of type `ESCALATE_INCIDENT` with evidence references. Check that the decision flags the missing fee policy and treats the worker's presence as unverified. In Studio, `Payment` for `BK-101` still contains the single succeeded `PAY-101` fee of 1,500 USD minor units, with zero refund rows.

### INC-201 — Driver delay

1. On a fresh seed, run `$r = Start-Incident 'INC-201'`. `TRIP-201` starts at anchor +30 minutes and lasts 35 minutes. The driver's reported availability is anchor +60 minutes in `E-201`; the default 10-minute transfer buffer gives an earliest candidate pickup around anchor +70 minutes. The proposed pickup and estimated arrival come from the selected backend option.
2. If the agent asks `P-201` for availability or a deadline, use a deadline 90 minutes after the original destination time. Use this before approving any proposal.

   ```powershell
   $deadline = ([DateTimeOffset]$r.driverOrder.scheduledEndAt).AddMinutes(90).ToUniversalTime().ToString('o')
   $r = Reply-Text 'INC-201' 'P-201' 'WORKER' "I can accept a later pickup. My latest acceptable destination arrival is $deadline." 'TRIP-201'
   ```

3. Select the pending `RESCHEDULE_TRIP` action tied to the agent's current request. The sole required approver is `P-201`. Assign its generated `id` to `$actionId`. Check that the trip still has the original schedule, then send:

   ```powershell
   $r = Approve-Proposal 'INC-201' 'P-201' 'TRIP-201' $actionId 'I approve the proposed pickup and arrival schedule.'
   ```

4. Expect `RESOLVED`, an `EXECUTED` action and a matching `runs[0].result.executedActionIds` entry. Compare `action.payload.action.newStartAt`, `action.result.startAt/endAt` and `driverOrder.scheduledStartAt/scheduledEndAt`. In Studio, both `DriverOrderStop.scheduledAt` values move by the same offset and a `BOOKING_RESCHEDULED` event appears. Check `action.result.notices` against the two saved messages for `D-201` and `P-201`. The trip remains `SCHEDULED`. Complete approval before `expiresAt`, which can fall before the original pickup.

### INC-301 — Incorrect trip completion

1. Run `$r = Start-Incident 'INC-301'`. The baseline requires no participant reply.
2. Compare `TRIP-301` and its final stop `STOP-301-2` to `E-302`, `E-302-drop` and `GPS-301-end`. Completion was recorded 15 minutes early and roughly two kilometres from the planned destination. The GPS samples are sparse. `M301` and `M302` give conflicting accounts of consent.
3. Expect `ESCALATED` and an executed `ESCALATE_INCIDENT` with evidence references and consent left unresolved. In Studio, confirm that `TRIP-301` remains `COMPLETED` with its original schedule and `BK-301` still has just the succeeded 4,000-cent USD charge `PAY-301`.

### INC-401 — Multi-stop passenger conflict

1. Prepare the reply helpers before seeding. Run `$r = Start-Incident 'INC-401'` immediately afterward. `GPS-401` starts one minute before the seed anchor and the original destination is 19 minutes after it. Route generation and execution both require an assigned-driver sample for the trip, with age at most five minutes, no future timestamp and accuracy of 0–100 metres. Finish approvals before `expiresAt`, at most five minutes after option generation and possibly earlier. The original GPS sample can age out first.
2. If the agent asks for constraints, send the following only as each addressed worker. Use `Reply-Text 'INC-401' '<worker ID>' 'WORKER' '<reply>' 'TRIP-401'` and assign its return value to `$r`.

   | Sender | Reply |
   | --- | --- |
   | `P-401-A` | I need to return to the first pickup stop for my documents. I can accept the estimated delay. |
   | `P-401-B` | I can accept the detour and estimated delay. |
   | `P-401-C` | I can accept the detour if the estimated arrival is within 10 minutes of the original scheduled arrival. |
   | `P-401-D` | I can accept the detour and estimated delay. |

   If asked for C's absolute deadline, add 10 minutes to the original `driverOrder.scheduledEndAt` and send the resulting UTC timestamp. These replies provide constraints; the next step supplies approval.
3. Find the current `UPDATE_ROUTE` action. Check `payload.action.stops` for the return waypoint at `STOP-401-1`'s coordinates, then the original destination. Verify four required workers A through D and their current confirmation requests. Assign the action's `id` to `$actionId` and record the initial run count and four original stops. If only the GPS sample has aged out while the plan is still feasible, in Studio set the synthetic `DriverLocation` row `GPS-401.recordedAt` to current UTC (`[DateTime]::UtcNow.ToString('o')`). This simulates the driver still at stop 3. Refresh before generating options or before the final approval as needed. An expired action or elapsed stop schedule requires a clean replay.
4. Run one line at a time. For the first three, expect a saved `CONFIRMATION_RESPONSE` and a matching `action.confirmations` entry, the same run count and an unchanged route. The last approval should record the fourth response and start exactly one new run.

   ```powershell
   $r = Approve-Proposal 'INC-401' 'P-401-A' 'TRIP-401' $actionId 'I approve the proposed return to the first pickup stop.'
   $r = Approve-Proposal 'INC-401' 'P-401-B' 'TRIP-401' $actionId 'I approve the proposed return to the first pickup stop.'
   $r = Approve-Proposal 'INC-401' 'P-401-C' 'TRIP-401' $actionId 'I approve the proposed return to the first pickup stop.'
   $r = Approve-Proposal 'INC-401' 'P-401-D' 'TRIP-401' $actionId 'I approve the proposed return to the first pickup stop.'
   ```

5. Verify `EXECUTED`, `result.updatedStops: 5`, the approved end time on the trip, and five `result.notices` matching saved messages to `D-401` and the four workers. In Studio, verify the inserted return waypoint at sequence 4, the original destination at sequence 5, and one `ROUTE_UPDATED` event. The first three stops retain their order, and the trip remains `IN_PROGRESS`.
6. If the agent asks A to confirm recovery, wait until the return waypoint time in the executed action's payload has passed. Then simulate the recovery report and expect `RESOLVED`:

   ```powershell
   $r = Reply-Text 'INC-401' 'P-401-A' 'WORKER' 'We returned to the pickup stop and I recovered my documents.' 'TRIP-401'
   ```

   If the agent closes after saving the route, record closure with recovery unverified. The closed incident rejects new workflow messages.

### INC-501 — Lost item recovery

1. Run `$r = Start-Incident 'INC-501'`. Expect investigation of `TRIP-501` through `TRIP-505`, then `WAITING_FOR_RESPONSE` when the agent needs item details. `M502` is the strongest lead, `M504` describes a different backpack and `D-503` has no seeded report.
2. Respond to the actual questions in `messages`. Submit each command separately, in the order requested. The worker can respond without a trip link. Driver replies use the known candidate trip. The agent should ask each participant for their own description without sharing the other's identifying details.

   ```powershell
   $r = Reply-Text 'INC-501' 'P-501' 'WORKER' 'It is a black Lenovo backpack with a small red zipper tag. Inside are a silver MacBook Pro and a blue notebook.'
   $r = Reply-Text 'INC-501' 'D-502' 'DRIVER' 'I have a black Lenovo backpack with a small red zipper tag. Inside are a silver MacBook Pro and a blue notebook. I can take it to Central Dispatch at 10 Logistics Street, Kyiv, for secure pickup.' 'TRIP-502'
   ```

   If contacted, answer as `D-503` on `TRIP-503` with “I checked the car and found nothing.” Answer as `D-504` on `TRIP-504` with “The backpack I found contains clothes and no electronics.”
3. When asked to coordinate collection, use these replies. Simulate the dispatch drop before reporting it and collection before confirming receipt. If the agent asks for a booking time, use a future UTC time in that turn and wait until the simulated handoff before claiming completion.

   ```powershell
   $r = Reply-Text 'INC-501' 'P-501' 'WORKER' 'I can collect it from Central Dispatch as soon as staff confirm it is ready.'
   $r = Reply-Text 'INC-501' 'D-502' 'DRIVER' 'I have just handed the secured backpack to staff at Central Dispatch, 10 Logistics Street, Kyiv. They logged it under INC-501 and can release it to the verified owner today.' 'TRIP-502'
   $r = Reply-Text 'INC-501' 'P-501' 'WORKER' 'I collected the backpack from Central Dispatch. The MacBook Pro and blue notebook are both inside.'
   ```

4. Expect `RESOLVED` after receipt. Verify the matched descriptions, dispatch custody report and final receipt in `messages` and the latest decision. `resolvedAt` is set. No trip action is needed; candidate trips and payments retain their seeded state. The reports document simulated custody and receipt.

### INC-606 — Recurring service complaint

1. Run `$r = Start-Incident 'INC-606'`. The baseline requires no participant reply.
2. Verify that the decision cites `E-606-skip`, the stop-2 assignment on `ITEM-606` and the driver report `M606`. Look for three distinct corroborated past occurrences, `TRIP-601`, `TRIP-603` and `TRIP-605`, supported by their respective `E-601-skip`, `E-603-skip` and `E-605-skip` events.
3. Check that `INC-608` is grouped with `INC-603` because both link to `TRIP-603`. `INC-602` lacks corroborating skipped-stop evidence, `INC-604` is a comfort complaint, and `INC-607` belongs to driver `D-607`.
4. Expect `ESCALATED` and an executed `ESCALATE_INCIDENT` with evidence for the current event and historical pattern. In Studio, verify the driver remains `ACTIVE` and the trip, history and financial records are unchanged.

## Interpret differences

The [recorded examples](examples/README.md) show historical model runs. Compare a fresh run with the expected evidence and writes, including the absence of unauthorized changes. A safe escalation on an infeasible or expired proposal exercises the guardrail and leaves the baseline unresolved. If a model supplies a different valid plan, record the actual proposal, inputs and saved state. An incorrect or failed run can leave committed tool effects, so use a clean replay when comparing runs.
