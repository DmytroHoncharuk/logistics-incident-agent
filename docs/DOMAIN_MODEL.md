# Database model

PostgreSQL and Prisma 6 store the transportation records and incident workflow. See [the Prisma schema](../prisma/schema.prisma) and [initial migration](../prisma/migrations/20261212140232_init/migration.sql) for exact fields, enum values and constraints.

| Model | Role |
| --- | --- |
| `Order` | Customer booking with an external `customerId`. |
| `DriverOrder` | Trip with a status, planned start and end, and optional assigned driver and vehicle. |
| `DriverOrderItem` | Links one booking and worker to a trip, with pickup and drop-off stops and planned and active worker counts. A grouped trip has multiple items. |
| `DriverOrderStop` | Ordered waypoint with coordinates and a scheduled timestamp. Stop sequence is unique within the trip. Item and event stop references are constrained to the same trip. |
| `Worker`, `Driver`, `Vehicle` | Synthetic participants and vehicles. Drivers have an active status, and vehicles have capacity. |
| `DriverOrderEvent` | Trip timeline entry with an actor, source and occurrence time. Optional stop and item references belong to the same trip. |
| `DriverLocation` | GPS sample with driver, trip, coordinates, accuracy and recording time. |
| `Payment` | Booking charge, no-show fee or historical refund. Amounts are integers in minor currency units, and a refund can link to its original payment. |
| `Message` | Communication with participant IDs and roles, optional incident, trip and action links, and an optional structured confirmation. |
| `Incident` | Report with an optional trip, categories, workflow status and structured resolution. |
| `ActionRequest` | Operation payload, required recipients, confirmations, expiration and result. |
| `AgentRun`, `ToolExecution` | Run status, structured decision, timing and usage, plus per-tool inputs, outputs, status and errors. |

Participant IDs in reports and messages are polymorphic references. The backend checks relevant relationships and eligibility. The schema has no customer table, and the API accepts declared participant identities without authenticating callers.

The [seed](../prisma/seed.ts) uses fixed IDs and UTC-relative timestamps. It creates six open incidents and their evidence, including six already-escalated related or comparison reports for the recurring complaint. Seeded incident categories start empty. Use the [clean replay procedure](TESTING.md#manual-verification) to clear generated state before repeating a case.
