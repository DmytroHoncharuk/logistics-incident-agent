-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('PENDING', 'CONFIRMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DriverOrderStatus" AS ENUM ('SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DriverOrderItemStatus" AS ENUM ('SCHEDULED', 'PICKED_UP', 'DROPPED_OFF', 'NO_SHOW', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DriverStatus" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "DriverEventType" AS ENUM ('DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'WAITING_STARTED', 'PASSENGER_PICKED_UP', 'PASSENGER_NO_SHOW', 'PASSENGER_DROPPED_OFF', 'STOP_SKIPPED', 'TRIP_STARTED', 'TRIP_COMPLETED', 'DRIVER_DELAY_REPORTED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED', 'ROUTE_UPDATED');

-- CreateEnum
CREATE TYPE "EventSource" AS ENUM ('DRIVER_APP', 'WORKER_APP', 'SUPPORT', 'BACKEND', 'AI_AGENT');

-- CreateEnum
CREATE TYPE "ParticipantRole" AS ENUM ('DRIVER', 'WORKER', 'CUSTOMER', 'SUPPORT', 'MANAGER', 'AGENT', 'SYSTEM');

-- CreateEnum
CREATE TYPE "PaymentType" AS ENUM ('CHARGE', 'NO_SHOW_FEE', 'REFUND');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MessageKind" AS ENUM ('TEXT', 'CONFIRMATION_REQUEST', 'CONFIRMATION_RESPONSE');

-- CreateEnum
CREATE TYPE "ConfirmationDecision" AS ENUM ('APPROVE', 'REJECT');

-- CreateEnum
CREATE TYPE "IncidentCategory" AS ENUM ('PASSENGER_NO_SHOW', 'DRIVER_DELAY', 'INCORRECT_TRIP_COMPLETION', 'MULTI_STOP_CONFLICT', 'LOST_ITEM_RECOVERY', 'SERVICE_COMPLAINT');

-- CreateEnum
CREATE TYPE "IncidentStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'WAITING_FOR_RESPONSE', 'RESOLVED', 'ESCALATED', 'FAILED');

-- CreateEnum
CREATE TYPE "AgentRunStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "AgentRunTrigger" AS ENUM ('INCIDENT_CREATED', 'MESSAGE_RECEIVED', 'MANUAL_RETRY');

-- CreateEnum
CREATE TYPE "ToolExecutionStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "ActionType" AS ENUM ('RESCHEDULE_TRIP', 'REASSIGN_DRIVER', 'UPDATE_ROUTE', 'REQUEST_REFUND', 'ESCALATE_INCIDENT');

-- CreateEnum
CREATE TYPE "ActionStatus" AS ENUM ('PENDING_CONFIRMATION', 'APPROVED', 'REJECTED', 'EXECUTED', 'EXPIRED', 'FAILED');

-- CreateTable
CREATE TABLE "orders" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "driver_orders" (
    "id" TEXT NOT NULL,
    "driverId" TEXT,
    "vehicleId" TEXT,
    "status" "DriverOrderStatus" NOT NULL DEFAULT 'SCHEDULED',
    "scheduledStartAt" TIMESTAMPTZ(3) NOT NULL,
    "scheduledEndAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "driver_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "driver_order_items" (
    "id" TEXT NOT NULL,
    "driverOrderId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "pickupStopId" TEXT NOT NULL,
    "dropoffStopId" TEXT NOT NULL,
    "plannedWorkerCount" INTEGER NOT NULL DEFAULT 1,
    "activeWorkerCount" INTEGER NOT NULL DEFAULT 1,
    "status" "DriverOrderItemStatus" NOT NULL DEFAULT 'SCHEDULED',

    CONSTRAINT "driver_order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "driver_order_stops" (
    "id" TEXT NOT NULL,
    "driverOrderId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "scheduledAt" TIMESTAMPTZ(3) NOT NULL,
    "address" TEXT,

    CONSTRAINT "driver_order_stops_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workers" (
    "id" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,

    CONSTRAINT "workers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drivers" (
    "id" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "status" "DriverStatus" NOT NULL DEFAULT 'ACTIVE',

    CONSTRAINT "drivers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicles" (
    "id" TEXT NOT NULL,
    "plateNumber" TEXT NOT NULL,
    "capacity" INTEGER NOT NULL,

    CONSTRAINT "vehicles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "driver_order_events" (
    "id" TEXT NOT NULL,
    "driverOrderId" TEXT NOT NULL,
    "itemId" TEXT,
    "stopId" TEXT,
    "type" "DriverEventType" NOT NULL,
    "actorId" TEXT,
    "actorType" "ParticipantRole" NOT NULL,
    "source" "EventSource" NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "metadata" JSONB,

    CONSTRAINT "driver_order_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "driver_locations" (
    "id" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "driverOrderId" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "accuracyMeters" DOUBLE PRECISION NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "driver_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "type" "PaymentType" NOT NULL,
    "status" "PaymentStatus" NOT NULL,
    "originalPaymentId" TEXT,
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" TEXT NOT NULL,
    "incidentId" TEXT,
    "driverOrderId" TEXT,
    "actionRequestId" TEXT,
    "senderId" TEXT NOT NULL,
    "senderRole" "ParticipantRole" NOT NULL,
    "recipientId" TEXT NOT NULL,
    "recipientRole" "ParticipantRole" NOT NULL,
    "content" TEXT NOT NULL,
    "kind" "MessageKind" NOT NULL DEFAULT 'TEXT',
    "confirmation" "ConfirmationDecision",
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "incidents" (
    "id" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "reporterRole" "ParticipantRole" NOT NULL,
    "driverOrderId" TEXT,
    "description" TEXT NOT NULL,
    "status" "IncidentStatus" NOT NULL DEFAULT 'OPEN',
    "categories" "IncidentCategory"[] DEFAULT ARRAY[]::"IncidentCategory"[],
    "context" JSONB,
    "resolution" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "resolvedAt" TIMESTAMPTZ(3),

    CONSTRAINT "incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_runs" (
    "id" TEXT NOT NULL,
    "incidentId" TEXT NOT NULL,
    "status" "AgentRunStatus" NOT NULL DEFAULT 'RUNNING',
    "trigger" "AgentRunTrigger" NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "result" JSONB,
    "error" TEXT,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "agent_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tool_executions" (
    "id" TEXT NOT NULL,
    "agentRunId" TEXT NOT NULL,
    "toolCallId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "output" JSONB,
    "durationMs" INTEGER,
    "status" "ToolExecutionStatus" NOT NULL DEFAULT 'RUNNING',
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tool_executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "action_requests" (
    "id" TEXT NOT NULL,
    "incidentId" TEXT NOT NULL,
    "type" "ActionType" NOT NULL,
    "status" "ActionStatus" NOT NULL DEFAULT 'PENDING_CONFIRMATION',
    "payload" JSONB NOT NULL,
    "requiredRecipients" JSONB NOT NULL,
    "confirmations" JSONB,
    "result" JSONB,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3),
    "executedAt" TIMESTAMPTZ(3),

    CONSTRAINT "action_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "orders_customerId_createdAt_idx" ON "orders"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX "driver_orders_driverId_scheduledStartAt_idx" ON "driver_orders"("driverId", "scheduledStartAt");

-- CreateIndex
CREATE INDEX "driver_orders_vehicleId_scheduledStartAt_idx" ON "driver_orders"("vehicleId", "scheduledStartAt");

-- CreateIndex
CREATE INDEX "driver_orders_status_scheduledStartAt_idx" ON "driver_orders"("status", "scheduledStartAt");

-- CreateIndex
CREATE INDEX "driver_order_items_driverOrderId_idx" ON "driver_order_items"("driverOrderId");

-- CreateIndex
CREATE INDEX "driver_order_items_orderId_idx" ON "driver_order_items"("orderId");

-- CreateIndex
CREATE INDEX "driver_order_items_workerId_driverOrderId_idx" ON "driver_order_items"("workerId", "driverOrderId");

-- CreateIndex
CREATE INDEX "driver_order_items_pickupStopId_idx" ON "driver_order_items"("pickupStopId");

-- CreateIndex
CREATE INDEX "driver_order_items_dropoffStopId_idx" ON "driver_order_items"("dropoffStopId");

-- CreateIndex
CREATE UNIQUE INDEX "driver_order_items_id_driverOrderId_key" ON "driver_order_items"("id", "driverOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "driver_order_stops_id_driverOrderId_key" ON "driver_order_stops"("id", "driverOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "driver_order_stops_driverOrderId_sequence_key" ON "driver_order_stops"("driverOrderId", "sequence");

-- CreateIndex
CREATE INDEX "drivers_status_idx" ON "drivers"("status");

-- CreateIndex
CREATE UNIQUE INDEX "vehicles_plateNumber_key" ON "vehicles"("plateNumber");

-- CreateIndex
CREATE INDEX "driver_order_events_driverOrderId_occurredAt_idx" ON "driver_order_events"("driverOrderId", "occurredAt");

-- CreateIndex
CREATE INDEX "driver_order_events_itemId_occurredAt_idx" ON "driver_order_events"("itemId", "occurredAt");

-- CreateIndex
CREATE INDEX "driver_order_events_stopId_occurredAt_idx" ON "driver_order_events"("stopId", "occurredAt");

-- CreateIndex
CREATE INDEX "driver_locations_driverOrderId_recordedAt_idx" ON "driver_locations"("driverOrderId", "recordedAt");

-- CreateIndex
CREATE INDEX "driver_locations_driverId_recordedAt_idx" ON "driver_locations"("driverId", "recordedAt");

-- CreateIndex
CREATE UNIQUE INDEX "payments_idempotencyKey_key" ON "payments"("idempotencyKey");

-- CreateIndex
CREATE INDEX "payments_orderId_createdAt_idx" ON "payments"("orderId", "createdAt");

-- CreateIndex
CREATE INDEX "payments_originalPaymentId_idx" ON "payments"("originalPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "messages_idempotencyKey_key" ON "messages"("idempotencyKey");

-- CreateIndex
CREATE INDEX "messages_driverOrderId_createdAt_idx" ON "messages"("driverOrderId", "createdAt");

-- CreateIndex
CREATE INDEX "messages_incidentId_createdAt_idx" ON "messages"("incidentId", "createdAt");

-- CreateIndex
CREATE INDEX "messages_senderId_createdAt_idx" ON "messages"("senderId", "createdAt");

-- CreateIndex
CREATE INDEX "messages_recipientId_createdAt_idx" ON "messages"("recipientId", "createdAt");

-- CreateIndex
CREATE INDEX "messages_actionRequestId_createdAt_idx" ON "messages"("actionRequestId", "createdAt");

-- CreateIndex
CREATE INDEX "incidents_driverOrderId_createdAt_idx" ON "incidents"("driverOrderId", "createdAt");

-- CreateIndex
CREATE INDEX "incidents_reporterId_createdAt_idx" ON "incidents"("reporterId", "createdAt");

-- CreateIndex
CREATE INDEX "incidents_status_createdAt_idx" ON "incidents"("status", "createdAt");

-- CreateIndex
CREATE INDEX "agent_runs_incidentId_startedAt_idx" ON "agent_runs"("incidentId", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "tool_executions_agentRunId_toolCallId_key" ON "tool_executions"("agentRunId", "toolCallId");

-- CreateIndex
CREATE UNIQUE INDEX "action_requests_idempotencyKey_key" ON "action_requests"("idempotencyKey");

-- CreateIndex
CREATE INDEX "action_requests_incidentId_status_idx" ON "action_requests"("incidentId", "status");

-- AddForeignKey
ALTER TABLE "driver_orders" ADD CONSTRAINT "driver_orders_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "drivers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_orders" ADD CONSTRAINT "driver_orders_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_order_items" ADD CONSTRAINT "driver_order_items_driverOrderId_fkey" FOREIGN KEY ("driverOrderId") REFERENCES "driver_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_order_items" ADD CONSTRAINT "driver_order_items_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_order_items" ADD CONSTRAINT "driver_order_items_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "workers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_order_items" ADD CONSTRAINT "driver_order_items_pickupStopId_driverOrderId_fkey" FOREIGN KEY ("pickupStopId", "driverOrderId") REFERENCES "driver_order_stops"("id", "driverOrderId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_order_items" ADD CONSTRAINT "driver_order_items_dropoffStopId_driverOrderId_fkey" FOREIGN KEY ("dropoffStopId", "driverOrderId") REFERENCES "driver_order_stops"("id", "driverOrderId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_order_stops" ADD CONSTRAINT "driver_order_stops_driverOrderId_fkey" FOREIGN KEY ("driverOrderId") REFERENCES "driver_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_order_events" ADD CONSTRAINT "driver_order_events_driverOrderId_fkey" FOREIGN KEY ("driverOrderId") REFERENCES "driver_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_order_events" ADD CONSTRAINT "driver_order_events_itemId_driverOrderId_fkey" FOREIGN KEY ("itemId", "driverOrderId") REFERENCES "driver_order_items"("id", "driverOrderId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_order_events" ADD CONSTRAINT "driver_order_events_stopId_driverOrderId_fkey" FOREIGN KEY ("stopId", "driverOrderId") REFERENCES "driver_order_stops"("id", "driverOrderId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_locations" ADD CONSTRAINT "driver_locations_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "drivers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_locations" ADD CONSTRAINT "driver_locations_driverOrderId_fkey" FOREIGN KEY ("driverOrderId") REFERENCES "driver_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_originalPaymentId_fkey" FOREIGN KEY ("originalPaymentId") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "incidents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_driverOrderId_fkey" FOREIGN KEY ("driverOrderId") REFERENCES "driver_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_actionRequestId_fkey" FOREIGN KEY ("actionRequestId") REFERENCES "action_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_driverOrderId_fkey" FOREIGN KEY ("driverOrderId") REFERENCES "driver_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "incidents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tool_executions" ADD CONSTRAINT "tool_executions_agentRunId_fkey" FOREIGN KEY ("agentRunId") REFERENCES "agent_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_requests" ADD CONSTRAINT "action_requests_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "incidents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
