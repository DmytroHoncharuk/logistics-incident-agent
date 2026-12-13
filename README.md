# Logistics Incident Agent

A NestJS backend that uses an OpenAI model to investigate workforce transportation incidents, coordinate participants, and apply approved trip changes.

## Business problem and product value

When a pickup is missed, a driver runs late, or a passenger disputes a fee, support staff must reconstruct what happened across trip records, messages, GPS samples, and payments. The agent gathers relevant evidence, asks targeted questions, and saves a traceable decision. The product goal is to reduce manual investigation and follow-up while keeping approvals and operational changes auditable.

## Scope and limitations

The demo uses synthetic data. It can investigate incidents, coordinate participants, propose feasible schedule and route changes or driver reassignments, and execute approved trip changes. Refund requests and escalations are stored for human review. Routing uses straight-line estimates, GPS comes from stored samples, and notices are internal records. Live dispatch, telemetry ingestion, external message delivery, and payment transfers are outside the demo scope.

## Quick start

Use Node.js 24, npm, and PostgreSQL. The bundled Docker Compose service runs PostgreSQL 17 on host port 5433. Run these commands from the repository root.

```sh
npm ci
cp .env.example .env
docker compose up -d --wait postgres
npm run prisma:generate
npx prisma migrate deploy
npm run prisma:seed
npm run start:dev
```

In PowerShell, use `Copy-Item .env.example .env`. Set `OPENAI_API_KEY` in `.env` before starting the API for live replays. `OPENAI_MODEL` defaults to `gpt-5-mini` and `PORT` to `3000`. If you already have a disposable PostgreSQL instance, set `DATABASE_URL` and skip the Compose command.

Check `GET /` at the configured origin. With the API running on the default port, open [Swagger UI](http://localhost:3000/docs) or [OpenAPI JSON](http://localhost:3000/docs-json).

## Verify the demo

Run `npm test -- --runInBand` for unit tests and `npm run test:e2e` for PostgreSQL-backed integration tests. The automated suites use no live model credentials.

For manual verification, use a clean demo schema and run each seeded incident through `POST /incidents/:id/run` with an empty body. Inspect persisted status, actions, messages, and run traces with `GET /incidents/:id`. Start `INC-201` and `INC-401` promptly after a clean seed. The [manual verification guide](docs/TESTING.md#manual-verification) gives the reset procedure, exact requests and participant replies, and database checks.

| Walkthrough | Scenario | Expected baseline outcome |
| --- | --- | --- |
| [INC-101](docs/TESTING.md#inc-101--passenger-no-show-dispute) | Passenger disputes a no-show fee after the driver agreed to wait | Escalate with the timeline, charge evidence, and policy gap. |
| [INC-201](docs/TESTING.md#inc-201--driver-delay) | Driver delay threatens the next pickup | Save the worker-approved reschedule and resolve. |
| [INC-301](docs/TESTING.md#inc-301--incorrect-trip-completion) | Trip ends short of the planned destination | Escalate with evidence of early completion and conflicting accounts of consent. |
| [INC-401](docs/TESTING.md#inc-401--multi-stop-passenger-conflict) | A worker requests a return to the first stop for forgotten documents | Save the route after all four workers approve. If the incident waits for recovery confirmation, record the worker's reply. |
| [INC-501](docs/TESTING.md#inc-501--lost-item-recovery) | A worker reports a missing backpack | Match independent descriptions, coordinate dispatch custody, and resolve after reported receipt. |
| [INC-606](docs/TESTING.md#inc-606--recurring-service-complaint) | A customer reports a recurring skipped pickup | Corroborate distinct occurrences and escalate the pattern. |

### Structured result example

This excerpt from `INC-101` shows how `runs[].result` connects a decision to evidence, a policy gap, and an action ID. [Recorded result](examples/incident-101/result.json)

```json
{
  "nextStatus": "ESCALATED",
  "facts": [
    {
      "description": "A USD 15.00 no-show fee succeeded at 14:01.",
      "evidenceRefs": ["PAY-101", "BK-101"]
    }
  ],
  "missingInformation": [
    "Applicable policy governing no-show fees when a driver agrees to an additional wait."
  ],
  "executedActionIds": ["81c79d0e-cff3-43ca-ad02-00fa762367c7"]
}
```

## Architecture and agent framework

```mermaid
flowchart LR
    Client[Client or participant] --> API[NestJS incident API]
    API --> Workflow[Incident workflow]
    Workflow --> Agent[Tool-using agent]
    Agent <-->|Vercel AI SDK| Model[OpenAI Responses API]
    Agent --> Tools[Scoped logistics tools]
    Workflow --> DB[(PostgreSQL via Prisma)]
    Tools --> DB
```

One agent combines investigation, coordination, and discovery instructions because the cases share evidence, permissions, and workflow state. Vercel AI SDK 6 connects to the OpenAI Responses API, and Zod validates tool inputs and structured results. NestJS owns the synchronous run lifecycle. Backend tools enforce scope and revalidate approvals and feasibility before applying changes. PostgreSQL stores incident state and traces so the next request can resume the workflow.

### Key trade-offs

- **Request-driven execution** keeps local deployment simple and lets an incident wait without an active model call. Active runs hold the HTTP request open, and an abandoned run has no automatic recovery.
- **Backend-owned actions** make approvals and mutations auditable. Supporting a new operation requires defining its tool and validation rules.
- **In-memory option tokens** keep unselected proposals lightweight. A process restart clears those tokens. Selected proposals and approvals persist in PostgreSQL.
- **System prompt in TypeScript** keeps prompt and tool changes in the same review and release for the MVP. If prompt changes need their own release cycle, move the prompt text to a separately versioned artifact, record its version on each agent run, and evaluate new versions against the incident scenarios before rollout. [Current system prompt](src/agent/agent.prompt.ts)

## Measured optimizations

Selective trip context limits the evidence returned to the model. Batched participant searches and outbound messages reduce separate tool calls. The table compares the recorded initial run of each workflow with its later optimized initial capture.

| Case | Input tokens, original → optimized | Tool execution records, original → optimized |
| --- | ---: | ---: |
| [INC-401](docs/examples/incident-401/README.md) | 57,950 → 39,422 | 8 → 6 |
| [INC-501](docs/examples/incident-501/README.md) | 50,087 → 20,597 | 9 → 3 |

These are individual historical captures on synthetic data. They describe initial runs only. Confirmation aggregation also avoids model calls for partial approvals. In the recorded INC-401 workflow, four approvals triggered one resumption.

## Real-world usage

Potential users include support and dispatch teams at workforce transport operators, shuttle services, and mobility platforms. A first deployment could help staff triage disputes, gather evidence, and coordinate schedule changes. Production would require authenticated participants and operator roles, tenant isolation, trusted dispatch and telemetry integrations, reliable message delivery, explicit operating and refund policies, human review, and monitoring with recovery for interrupted runs.

## Documentation

- [Business cases and acceptance criteria](docs/BUSINESS_CASES.md)
- [Architecture and tools](docs/ARCHITECTURE.md)
- [Database model](docs/DOMAIN_MODEL.md)
- [API and output reference](docs/OUTPUT_REFERENCE.md)
- [Recorded examples](docs/examples/README.md)
