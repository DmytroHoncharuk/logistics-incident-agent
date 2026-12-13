# Architecture

One tool-using agent runs inside a NestJS application. The model selects evidence, asks questions and proposes a decision. Backend services scope tool calls, compute feasible options, validate approvals and persist allowed changes. PostgreSQL stores transportation records and workflow state through Prisma 6. [Database model](DOMAIN_MODEL.md)

```mermaid
flowchart LR
    Client --> Controller[IncidentsController]
    Controller --> Workflow[IncidentExecutionService]
    Workflow --> Agent[AgentService]
    Agent <--> OpenAI[OpenAI Responses API via AI SDK]
    Agent --> TripTools[TripToolsService]
    Agent --> IncidentTools[IncidentToolsService]
    Agent --> MessagingTools[MessagingToolsService]
    TripTools --> Logistics[LogisticsService]
    IncidentTools --> Incidents[IncidentService]
    MessagingTools --> Messaging[MessagingService]
    Workflow --> DB[(PostgreSQL)]
    Logistics --> DB
    Incidents --> DB
    Messaging --> DB
```

## Request lifecycle

- `POST /incidents` creates an incident and runs it. `POST /incidents/:id/run` claims a run for an existing incident in `OPEN`, `WAITING_FOR_RESPONSE` or `FAILED`. A run claim sets `IN_PROGRESS`. An active run or closed incident rejects a new run with HTTP 409.
- The agent loads the report, incident messages, action requests and latest completed decision. It selects and combines the investigation, coordination and discovery instructions in a single bounded tool loop. Retrieved content is evidence. Authorization comes from backend rules.
- `POST /incidents/:id/messages` accepts eligible participant messages. Text can resume the agent. A partial structured approval updates the action and returns without starting a run. The final required approval or first valid rejection can resume the agent. Confirmation recording and run claiming use a serializable transaction with conflict retries.
- Each model run has a 120-second timeout, a 15-step limit, and a 25-tool-call budget. The AI SDK is configured with two retries, and transient tool errors can receive up to three attempts. Runs and tool calls have separate status and audit records.
- The backend checks the decision against action records and workflow state. It requires an executed escalation action for `ESCALATED` and blocks `RESOLVED` while unexpired required actions are pending or approved. To enter `WAITING_FOR_RESPONSE`, it checks for pending confirmation or a latest qualifying outbound agent message. Automatic trip-change notices alone do not establish a reason to wait.
- The API returns the persisted incident detail after the run. Waiting consumes no model calls. The prototype has no background action-expiry sweep or crash recovery for an abandoned in-progress run. A failed run can leave previously committed tool writes. [API and output reference](OUTPUT_REFERENCE.md)

## Tools

Trip, incident, and messaging tools each delegate to the corresponding backend service. The agent registers all three groups and applies the same scoping and auditing to every tool.

The [tool input schemas](../src/ai-tools/tool-input.schemas.ts) define the inputs and limits for tools exposed to the agent. The incident HTTP endpoints reuse the [incident search schema](../src/incidents/incident-search.schema.ts) and [message input schema](../src/messaging/message.schemas.ts). The logistics service validates stored trip actions against the [trip action envelope schema](../src/logistics/trip.schemas.ts).

| Tool | Contract |
| --- | --- |
| `get_trip_context` | Retrieve a trip using exactly one of `driverOrderId` or `orderId`. Optional `include` selects schedule, driver, vehicle, items, stops, events, GPS or payments. |
| `search_trips` | Find scoped candidate trips by participant, trip status or schedule window. |
| `search_messages` | Search scoped communications by participant, trip, incident, text or time. Supports a batch of participant IDs. |
| `search_incidents` | Search scoped incidents by participant, driver, status, time or category. Category filters also admit uncategorized records. |
| `get_resolution_options` | Generate feasible reschedule, reassignment or route options. Select one by its temporary token and an idempotency key to persist the action. |
| `send_message` | Persist one message or a batch with per-item outcomes. Agent writes cannot create participant confirmation responses. |
| `execute_trip_action` | Revalidate and execute an approved trip action by its action ID. |
| `request_refund` | Record a refund request for an eligible payment or booking reference, with a reason, evidence and an idempotency key. The backend calculates the remaining refundable amount. |
| `escalate_incident` | Persist an internal escalation with a reason, findings and evidence references. |

## Action rules

1. The backend generates a proposal with required approvers and expiry. Unselected tokens are held in memory for up to 15 minutes, subject to earlier schedule cutoffs. Route options are limited to five minutes or an earlier cutoff.
2. The selected action records the exact proposal and its approvers. Reschedules and route changes require eligible workers from the trip manifest. Reassignment and refund requests require `OPERATIONS_MANAGER` with role `MANAGER`.
3. Required approvals are tied to the current action and participant ID and role. A rejection terminates that proposal. Replaying a recorded confirmation or executed action preserves the existing outcome.
4. Trip execution rechecks the expiry, required approvers, baseline and feasibility. Route feasibility uses assigned-driver GPS with age at most five minutes and accuracy of 0–100 metres. The route estimate uses straight-line distance and deterministic travel times. A material change needs a fresh proposal and approvals.
5. Successful trip execution commits the action and trip change together. Reschedules and route updates also persist internal notices in that transaction. The refund action records a request for review. An escalation moves the incident to `ESCALATED` and creates an executed internal action.

The API checks declared participant eligibility and has no HTTP authentication or production tenant isolation. The synthetic demo has no live dispatch, telemetry ingestion, external delivery or payment transfers. See [verification](TESTING.md) for exercised cases and database assertions.
