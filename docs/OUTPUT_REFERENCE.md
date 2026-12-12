# API and output reference

The default origin is `http://localhost:3000`. Swagger UI is at `/docs` and the OpenAPI document is at `/docs-json`. For replay requests and fixture IDs, use [manual verification](TESTING.md#manual-verification).

## HTTP endpoints

| Method and path | Request and result |
| --- | --- |
| `GET /` | Health response `{"status":"ok"}`. |
| `GET /incidents` | Optional `status` and integer `limit` from 1 to 50, default 20. Returns newest incidents first with the linked trip where available. |
| `GET /incidents/:id` | Returns incident detail. |
| `POST /incidents` | Creates an incident and runs it synchronously. Required JSON fields are `reporterId`, `reporterRole` and `description` (1–4,000 characters after trimming). Optional fields are `driverOrderId`, `categories` and JSON object `context`. The new ID is returned in `id`. |
| `POST /incidents/:id/run` | Runs or retries the named incident. No body. |
| `POST /incidents/:id/messages` | Records a single message and resumes when needed. The path supplies the incident ID. |

Send JSON with `Content-Type: application/json`. Successful GETs return 200 and successful POSTs return 201, including accepted confirmation replays. The error envelope contains `statusCode`, `message`, `path` and `timestamp`. Invalid bodies return 400. Missing records can return 404. Active or closed workflows and new expired or non-confirmable approvals return 409. Inspect the incident and run statuses even after HTTP 201 because agent execution can fail after the request has been accepted.

### Inbound messages

Required fields are `senderId`, `senderRole`, `recipientId`, `recipientRole` and `content` (1–4,000 characters). Role values are `DRIVER`, `WORKER`, `CUSTOMER`, `SUPPORT`, `MANAGER`, `AGENT` and `SYSTEM`. Inbound senders must be eligible participants and may use the first five roles. For demo replies set the recipient to `LOGISTICS_AGENT` with role `AGENT`.

`kind` defaults to `TEXT`. For `CONFIRMATION_RESPONSE`, supply `actionRequestId` and `confirmation` (`APPROVE` or `REJECT`). A `CONFIRMATION_REQUEST` requires an action reference and is used by the agent to solicit decisions. Optional `driverOrderId` must match the action or message context when supplied. An optional `idempotencyKey` is 8–200 characters. Reuse it only for an identical operation.

## Incident detail

| Field | What to verify |
| --- | --- |
| `id`, `reporterId`, `reporterRole`, `description`, `context` | The report and its declared participant. |
| `driverOrderId`, `driverOrder` | Optional linked trip with core fields such as status and schedule. Check stops, events, locations and payments in tool output or the database. |
| `status`, `categories`, `resolution`, `resolvedAt` | Persisted workflow state, classifications and latest decision or outcome. States are `OPEN`, `IN_PROGRESS`, `WAITING_FOR_RESPONSE`, `RESOLVED`, `ESCALATED` and `FAILED`. |
| `messages` | Messages ordered by creation time. Check sender, recipient, kind, content, optional trip and action references, and structured `confirmation` when applicable. |
| `actionRequests` | Operations ordered by creation time. Confirm the actual action state and result. |
| `runs` | Up to ten most recent runs by start time, each with its tool executions. Use timestamps and IDs to correlate records. |

### Runs and tool traces

An `AgentRun` records its `status` (`RUNNING`, `COMPLETED`, `FAILED`), `trigger` (`INCIDENT_CREATED`, `MESSAGE_RECEIVED`, `MANUAL_RETRY`), `model`, timestamps, input/output token usage, `result` and `error`. A completed run can end in waiting or escalation.

A completed decision has `categories`, `nextStatus`, `summary`, `facts`, `unverifiedClaims`, `missingInformation`, `policyRefs`, `proposedActionIds` and `executedActionIds`. A fact or claim has `description` and `evidenceRefs`. Compare references with actual records and distinguish participant reports from corroborated observations.

Each `toolExecutions` entry provides `toolName`, `toolCallId`, `input`, `output`, `durationMs`, `status` (`RUNNING`, `SUCCEEDED`, `FAILED`) and any `error`. Review per-item results for batches. Redaction masks selected sensitive fields, and free text and identifiers can still contain sensitive data.

### Actions

| Field | What to verify |
| --- | --- |
| `id`, `type`, `status` | Use the action ID from a current confirmation request. Trip types are `RESCHEDULE_TRIP`, `REASSIGN_DRIVER` and `UPDATE_ROUTE`. Other types are `REQUEST_REFUND` and `ESCALATE_INCIDENT`. |
| `payload` | Exact selected trip operation is under `payload.action`. Refund and escalation payloads use their own shapes. |
| `requiredRecipients`, `confirmations` | Match IDs and roles. A recorded confirmation includes its decision, message ID and timestamp. |
| `expiresAt`, `executedAt`, `result` | Verify expiry before approval and check the committed result after execution. A reschedule or route-update result includes notices with message IDs and recipients. |
| `idempotencyKey` | Replay key for the original operation, redacted in published examples. |

An approval-dependent action starts as `PENDING_CONFIRMATION`, becomes `APPROVED` if all required participants approve or `REJECTED` on a valid rejection. Execution can yield `EXECUTED`, `EXPIRED` or `FAILED`. Approval alone leaves the trip unchanged. Escalation is recorded directly as an executed internal action. A refund request is a review record with `payload.operation: "REQUEST_ONLY"`.

Use the [recorded examples](examples/README.md) to explore archived runs. For a current replay, match executed actions and notices to committed schedule, stop and event changes. A route change represents the saved plan, and a recovery message represents reported custody or receipt.
