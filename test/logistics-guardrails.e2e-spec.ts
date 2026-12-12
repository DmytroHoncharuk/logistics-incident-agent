import { randomUUID } from 'node:crypto';
import { LogisticsToolsService } from '../src/ai-tools/logistics-tools.service';
import { IncidentService } from '../src/incidents/incident.service';
import { LogisticsService } from '../src/logistics/logistics.service';
import { MessagingService } from '../src/messaging/messaging.service';
import { PrismaService } from '../src/prisma/prisma.service';

const databaseUrl = process.env.CONFIRMATION_TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

describeWithDatabase(
  'Logistics tools and state persistence (PostgreSQL integration)',
  () => {
    let prisma: PrismaService;
    let incidents: IncidentService;
    let logistics: LogisticsService;
    let messaging: MessagingService;
    let tools: LogisticsToolsService['tools'];
    let incidentId: string;
    let tripId: string;
    let driverId: string;
    let workerId: string;
    let orderId: string;
    let pickupId: string;
    let dropoffId: string;
    let sampleId: string;
    let now: Date;

    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
    const options = { toolCallId: 'integration', messages: [] };
    const route = () => ({
      incidentId,
      driverOrderId: tripId,
      actionTypes: ['UPDATE_ROUTE' as const],
      routeRequest: { returnToStopId: pickupId },
    });

    beforeAll(async () => {
      prisma = new PrismaService({ datasourceUrl: databaseUrl });
      await prisma.$connect();
      incidents = new IncidentService(prisma);
      messaging = new MessagingService(prisma);
      logistics = new LogisticsService(prisma, incidents, messaging);
      tools = new LogisticsToolsService(logistics, incidents, messaging).tools;
    });

    beforeEach(async () => {
      [
        incidentId,
        tripId,
        driverId,
        workerId,
        orderId,
        pickupId,
        dropoffId,
        sampleId,
      ] = Array.from({ length: 8 }, () => randomUUID());
      // The route uses an explicit clock. Leave enough time for real-time confirmations.
      now = new Date(Date.now() + 120_000);
      await prisma.$transaction(async (tx) => {
        await tx.driver.create({
          data: { id: driverId, firstName: 'Test', lastName: 'Driver' },
        });
        await tx.worker.create({
          data: { id: workerId, firstName: 'Test', lastName: 'Worker' },
        });
        await tx.order.create({
          data: { id: orderId, customerId: 'test-customer' },
        });
        await tx.driverOrder.create({
          data: {
            id: tripId,
            driverId,
            status: 'IN_PROGRESS',
            scheduledStartAt: at(-10),
            scheduledEndAt: at(12),
            stops: {
              create: [
                {
                  id: pickupId,
                  sequence: 1,
                  latitude: 50,
                  longitude: 30,
                  scheduledAt: at(-10),
                },
                {
                  id: dropoffId,
                  sequence: 2,
                  latitude: 50,
                  longitude: 30.1,
                  scheduledAt: at(12),
                },
              ],
            },
          },
        });
        const item = await tx.driverOrderItem.create({
          data: {
            orderId,
            driverOrderId: tripId,
            workerId,
            pickupStopId: pickupId,
            dropoffStopId: dropoffId,
            status: 'PICKED_UP',
          },
        });
        await tx.driverOrderEvent.create({
          data: {
            driverOrderId: tripId,
            stopId: pickupId,
            itemId: item.id,
            actorId: driverId,
            actorType: 'DRIVER',
            type: 'PASSENGER_PICKED_UP',
            source: 'DRIVER_APP',
            occurredAt: at(-10),
          },
        });
        await tx.driverLocation.create({
          data: {
            id: sampleId,
            driverId,
            driverOrderId: tripId,
            latitude: 50,
            longitude: 30,
            accuracyMeters: 10,
            recordedAt: at(-1),
          },
        });
        await tx.incident.create({
          data: {
            id: incidentId,
            driverOrderId: tripId,
            reporterId: workerId,
            reporterRole: 'WORKER',
            description: 'Route and refund integration fixture.',
            status: 'IN_PROGRESS',
          },
        });
      });
    });

    afterEach(async () => {
      await prisma.$transaction([
        prisma.message.deleteMany({ where: { incidentId } }),
        prisma.actionRequest.deleteMany({ where: { incidentId } }),
        prisma.incident.deleteMany({ where: { id: incidentId } }),
        prisma.payment.deleteMany({ where: { orderId, type: 'REFUND' } }),
        prisma.payment.deleteMany({ where: { orderId } }),
        prisma.driverOrderEvent.deleteMany({
          where: { driverOrderId: tripId },
        }),
        prisma.driverLocation.deleteMany({ where: { driverOrderId: tripId } }),
        prisma.driverOrderItem.deleteMany({ where: { driverOrderId: tripId } }),
        prisma.driverOrderStop.deleteMany({ where: { driverOrderId: tripId } }),
        prisma.driverOrder.deleteMany({ where: { id: tripId } }),
        prisma.order.deleteMany({ where: { id: orderId } }),
        prisma.worker.deleteMany({
          where: { id: { in: [workerId, workerId + '-unrelated'] } },
        }),
        prisma.driver.deleteMany({ where: { id: driverId } }),
      ]);
    });
    afterAll(async () => prisma.$disconnect());

    async function approveRoute() {
      const [proposal] = (await logistics.getResolutionOptions(route(), now))
        .options;
      expect(proposal).toBeDefined();
      const selected = await logistics.getResolutionOptions(
        {
          ...route(),
          selectedOptionToken: proposal.optionToken,
          idempotencyKey: `route:${incidentId}`,
        },
        now,
      );
      const actionId = selected.selectedActionRequestId!;
      await messaging.sendMessage({
        incidentId,
        actionRequestId: actionId,
        senderId: workerId,
        senderRole: 'WORKER',
        recipientId: 'LOGISTICS_AGENT',
        recipientRole: 'AGENT',
        kind: 'CONFIRMATION_RESPONSE',
        confirmation: 'APPROVE',
        content: 'I approve this route.',
      });
      return { actionId, proposal };
    }

    it('offers a route with fresh GPS, then refuses the same trip with only stale GPS', async () => {
      expect(
        (await logistics.getResolutionOptions(route(), now)).options,
      ).toHaveLength(1);
      await prisma.driverLocation.update({
        where: { id: sampleId },
        data: { recordedAt: at(-6) },
      });
      expect(
        (await logistics.getResolutionOptions(route(), now)).options,
      ).toEqual([]);
    });

    it('rejects an approved route that GPS now proves unreachable without changing the trip', async () => {
      const { actionId } = await approveRoute();
      await prisma.driverLocation.update({
        where: { id: sampleId },
        data: { latitude: 52 },
      });
      await expect(
        logistics.executeTripAction(actionId, now),
      ).rejects.toMatchObject({ code: 'ACTION_NO_LONGER_FEASIBLE' });
      expect(
        await prisma.actionRequest.findUniqueOrThrow({
          where: { id: actionId },
        }),
      ).toMatchObject({ status: 'FAILED' });
      expect(
        await prisma.driverOrder.findUniqueOrThrow({ where: { id: tripId } }),
      ).toMatchObject({ scheduledEndAt: at(12) });
      expect(
        await prisma.driverOrderStop.count({
          where: { driverOrderId: tripId },
        }),
      ).toBe(2);
      expect(
        await prisma.message.count({
          where: { actionRequestId: actionId, kind: 'TEXT' },
        }),
      ).toBe(0);
    });

    it('expires at the proposal deadline without writing route changes', async () => {
      const { actionId, proposal } = await approveRoute();
      // Five minutes for confirmation. The original first future stop is twelve minutes away.
      expect(proposal.validUntil).toBe(at(5).toISOString());
      await expect(
        logistics.executeTripAction(actionId, at(5)),
      ).rejects.toMatchObject({ code: 'ACTION_EXPIRED' });
      expect(
        await prisma.actionRequest.findUniqueOrThrow({
          where: { id: actionId },
        }),
      ).toMatchObject({ status: 'EXPIRED' });
      expect(
        await prisma.driverOrderEvent.count({
          where: { driverOrderId: tripId, type: 'ROUTE_UPDATED' },
        }),
      ).toBe(0);
      expect(
        await prisma.driverOrderStop.count({
          where: { driverOrderId: tripId },
        }),
      ).toBe(2);
    });

    it('persists the approved route and participant notices exactly once on replay', async () => {
      const { actionId } = await approveRoute();
      const initial = await logistics.executeTripAction(actionId, now);
      const replay = await logistics.executeTripAction(actionId, at(10));
      expect(initial).toMatchObject({
        status: 'EXECUTED',
        idempotentReplay: false,
      });
      expect(replay).toEqual({ ...initial, idempotentReplay: true });
      // Departure after five minutes of approval time, one minute for the
      // return waypoint, then fifteen minutes for the roughly 7.15 km leg.
      expect(
        await prisma.driverOrder.findUniqueOrThrow({ where: { id: tripId } }),
      ).toMatchObject({
        status: 'IN_PROGRESS',
        scheduledEndAt: at(21),
      });
      expect(
        await prisma.driverOrderStop.findMany({
          where: { driverOrderId: tripId },
          orderBy: { sequence: 'asc' },
        }),
      ).toMatchObject([
        { id: pickupId, sequence: 1, scheduledAt: at(-10) },
        { sequence: 2, scheduledAt: at(6), latitude: 50, longitude: 30 },
        { id: dropoffId, sequence: 3, scheduledAt: at(21) },
      ]);
      expect(
        await prisma.driverOrderEvent.count({
          where: { driverOrderId: tripId, type: 'ROUTE_UPDATED' },
        }),
      ).toBe(1);
      const notices = await prisma.message.findMany({
        where: { actionRequestId: actionId, kind: 'TEXT' },
        orderBy: { recipientRole: 'asc' },
      });
      expect(
        notices.map((notice) => [notice.recipientId, notice.recipientRole]),
      ).toEqual([
        [driverId, 'DRIVER'],
        [workerId, 'WORKER'],
      ]);
      for (const notice of notices)
        expect(notice.content).toContain('The trip is still in progress.');
    });

    it('validates refund ownership and balance, reserves one human-approved request and blocks premature closure', async () => {
      const charge = await prisma.payment.create({
        data: {
          orderId,
          type: 'CHARGE',
          status: 'SUCCEEDED',
          amount: 1500,
          currency: 'USD',
        },
      });
      const refund = await prisma.payment.create({
        data: {
          orderId,
          type: 'REFUND',
          status: 'SUCCEEDED',
          amount: 500,
          currency: 'EUR',
          originalPaymentId: charge.id,
        },
      });
      const input = {
        incidentId,
        paymentId: charge.id,
        reason: 'Service dispute.',
        evidenceRefs: ['recorded-dispute'],
        idempotencyKey: `refund:${incidentId}`,
      };
      await expect(incidents.createRefundRequest(input)).rejects.toMatchObject({
        code: 'INVALID_PAYMENT_DATA',
      });
      await prisma.payment.update({
        where: { id: refund.id },
        data: { currency: 'USD' },
      });

      const outsider = await prisma.incident.create({
        data: {
          reporterId: 'not-the-order-customer',
          reporterRole: 'CUSTOMER',
          description: 'Outside order.',
        },
      });
      try {
        await expect(
          incidents.createRefundRequest({ ...input, incidentId: outsider.id }),
        ).rejects.toMatchObject({ code: 'PAYMENT_NOT_FOUND' });
      } finally {
        await prisma.incident.delete({ where: { id: outsider.id } });
      }
      const replies = await Promise.allSettled([
        incidents.createRefundRequest(input),
        incidents.createRefundRequest({
          ...input,
          idempotencyKey: input.idempotencyKey + ':concurrent',
        }),
      ]);
      expect(
        replies.filter((reply) => reply.status === 'fulfilled'),
      ).toHaveLength(1);
      const [saved] = await prisma.actionRequest.findMany({
        where: { incidentId, type: 'REQUEST_REFUND' },
      });
      expect(saved).toMatchObject({
        status: 'PENDING_CONFIRMATION',
        payload: {
          paymentId: charge.id,
          amount: 1000,
          currency: 'USD',
          operation: 'REQUEST_ONLY',
        },
        requiredRecipients: [{ id: 'OPERATIONS_MANAGER', role: 'MANAGER' }],
      });
      await expect(
        incidents.createRefundRequest({
          ...input,
          idempotencyKey: saved.idempotencyKey,
        }),
      ).resolves.toMatchObject({
        idempotentReplay: true,
        actionRequest: { id: saved.id },
      });
      await expect(
        incidents.createRefundRequest({
          ...input,
          idempotencyKey: input.idempotencyKey + ':duplicate',
        }),
      ).rejects.toMatchObject({
        code: 'REFUND_ALREADY_REQUESTED',
      });
      await expect(
        logistics.executeTripAction(saved.id, now),
      ).rejects.toMatchObject({ code: 'INVALID_ACTION_TYPE' });
      await expect(
        incidents.transitionState(incidentId, 'RESOLVED'),
      ).rejects.toMatchObject({ code: 'INCIDENT_ACTIONS_PENDING' });
      expect(await prisma.payment.count({ where: { orderId } })).toBe(2);
      expect(await prisma.actionRequest.count({ where: { incidentId } })).toBe(
        1,
      );
      expect(
        await prisma.incident.findUniqueOrThrow({ where: { id: incidentId } }),
      ).toMatchObject({ status: 'IN_PROGRESS' });
    });

    it('persists a revised resolution in a terminal state and refuses escalation from that state', async () => {
      await incidents.transitionState(incidentId, 'RESOLVED', {
        summary: 'Original.',
      });
      const original = await prisma.incident.findUniqueOrThrow({
        where: { id: incidentId },
      });
      expect(original.resolvedAt).not.toBeNull();
      await incidents.transitionState(incidentId, 'RESOLVED', {
        summary: 'Corrected.',
      });
      await expect(
        incidents.escalateIncident({
          incidentId,
          reason: 'Late escalation.',
          findings: [],
          evidenceRefs: [],
          idempotencyKey: `escalate:${incidentId}`,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_INCIDENT_TRANSITION' });
      expect(
        await prisma.incident.findUniqueOrThrow({ where: { id: incidentId } }),
      ).toMatchObject({
        status: 'RESOLVED',
        resolvedAt: original.resolvedAt,
        resolution: { summary: 'Corrected.' },
      });
      expect(await prisma.actionRequest.count({ where: { incidentId } })).toBe(
        0,
      );
    });

    it('batches independent messages, reports rejected items and preserves searchable evidence on replay', async () => {
      const send = tools.send_message.execute!;
      const outsider = await prisma.worker.create({
        data: {
          id: workerId + '-unrelated',
          firstName: 'Unrelated',
          lastName: 'Worker',
        },
      });
      const input = {
        incidentId,
        senderId: 'LOGISTICS_AGENT',
        senderRole: 'AGENT' as const,
        messages: [
          {
            recipientId: workerId,
            recipientRole: 'WORKER' as const,
            content: 'Worker update.',
            kind: 'TEXT' as const,
          },
          {
            recipientId: driverId,
            recipientRole: 'DRIVER' as const,
            content: 'Driver update.',
            kind: 'TEXT' as const,
          },
          {
            recipientId: workerId,
            recipientRole: 'WORKER' as const,
            content: 'Forged confirmation.',
            kind: 'CONFIRMATION_RESPONSE' as const,
            confirmation: 'APPROVE' as const,
          },
          {
            recipientId: outsider.id,
            recipientRole: 'WORKER' as const,
            content: 'Unrelated update.',
            kind: 'TEXT' as const,
          },
        ],
      };
      expect(await send(input, options)).toMatchObject({
        ok: true,
        data: {
          results: [
            { recipientId: workerId, status: 'SENT' },
            { recipientId: driverId, status: 'SENT' },
            {
              recipientId: workerId,
              status: 'FAILED',
              error: { code: 'TOOL_SCOPE_VIOLATION' },
            },
            {
              recipientId: outsider.id,
              status: 'FAILED',
              error: { code: 'TOOL_SCOPE_VIOLATION' },
            },
          ],
        },
      });
      const saved = await prisma.message.findMany({
        where: { incidentId },
        orderBy: { recipientRole: 'desc' },
      });
      expect(saved).toHaveLength(2);
      expect(saved).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            senderId: 'LOGISTICS_AGENT',
            recipientId: workerId,
            content: 'Worker update.',
          }),
          expect.objectContaining({
            senderId: 'LOGISTICS_AGENT',
            recipientId: driverId,
            content: 'Driver update.',
          }),
        ]),
      );
      const ids = new Map(
        saved.map((message) => [message.recipientId, message.id]),
      );
      expect(await send(input, options)).toMatchObject({
        ok: true,
        data: {
          results: [
            { messageId: ids.get(workerId), status: 'REPLAYED' },
            { messageId: ids.get(driverId), status: 'REPLAYED' },
            { status: 'FAILED' },
            { status: 'FAILED' },
          ],
        },
      });
      const { message: reply } = await messaging.sendMessage({
        incidentId,
        senderId: workerId,
        senderRole: 'WORKER',
        recipientId: 'LOGISTICS_AGENT',
        recipientRole: 'AGENT',
        content: 'Worker reply.',
      });
      const search = tools.search_messages.execute!;
      expect(
        await search(
          {
            incidentId,
            participantIds: [workerId, driverId, workerId],
            limit: 1,
          },
          options,
        ),
      ).toMatchObject({
        ok: true,
        data: {
          messages: [expect.objectContaining({ incidentId })],
          truncated: true,
        },
      });
      expect(
        await search(
          { incidentId, participantIds: [workerId, driverId], limit: 3 },
          options,
        ),
      ).toMatchObject({
        ok: true,
        data: {
          messages: expect.arrayContaining(
            [...saved, reply]
              .map((message) => ({
                id: message.id,
                content: message.content,
                createdAt: message.createdAt,
                verification: 'UNVERIFIED_UNLESS_CORROBORATED',
              }))
              .map((message) => expect.objectContaining(message)),
          ),
          truncated: false,
        },
      });
      expect(await prisma.message.count({ where: { incidentId } })).toBe(3);
    });
  },
);
