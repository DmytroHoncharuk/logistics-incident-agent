import {
  ConfirmationDecision,
  DriverOrderStatus,
  IncidentCategory,
  IncidentStatus,
  MessageKind,
  ParticipantRole,
} from '@prisma/client';
import { z } from 'zod';

export const participantSchema = z.object({
  id: z.string().min(1),
  role: z.nativeEnum(ParticipantRole),
});

const isoDateTime = z.string().datetime({ offset: true });
const coordinate = z.number().finite();

export const rescheduleTripSchema = z.object({
  type: z.literal('RESCHEDULE_TRIP'),
  driverOrderId: z.string().min(1),
  newStartAt: isoDateTime,
});

export const reassignDriverSchema = z.object({
  type: z.literal('REASSIGN_DRIVER'),
  driverOrderId: z.string().min(1),
  newDriverId: z.string().min(1),
  newVehicleId: z.string().min(1).optional(),
});

export const updateRouteSchema = z.object({
  type: z.literal('UPDATE_ROUTE'),
  driverOrderId: z.string().min(1),
  stops: z
    .array(
      z.object({
        sequence: z.number().int().positive(),
        id: z.string().min(1).optional(),
        latitude: coordinate.min(-90).max(90),
        longitude: coordinate.min(-180).max(180),
        scheduledAt: isoDateTime,
        address: z.string().min(1).optional(),
      }),
    )
    .min(2),
  completedStopIds: z.array(z.string().min(1)),
});

export const tripActionSchema = z.discriminatedUnion('type', [
  rescheduleTripSchema,
  reassignDriverSchema,
  updateRouteSchema,
]);

export const resolutionConstraintsSchema = z.object({
  latestArrivalAt: isoDateTime.optional(),
  minimumTransferMinutes: z.number().int().min(0).max(120).optional(),
});

export const tripActionEnvelopeSchema = z.object({
  version: z.literal(1),
  optionId: z.string().min(1),
  incidentId: z.string().min(1),
  action: tripActionSchema,
  constraints: resolutionConstraintsSchema,
  requiredRecipients: z.array(participantSchema),
  selectedAt: isoDateTime,
  tripBaseline: z.string().optional(),
});

export const dateRangeFields = {
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
};

export const tripContextSectionSchema = z.enum([
  'schedule',
  'driver',
  'vehicle',
  'items',
  'stops',
  'events',
  'gps',
  'payments',
]);

const sendMessageSchema = z.object({
  incidentId: z.string().min(1).optional(),
  driverOrderId: z.string().min(1).optional(),
  actionRequestId: z.string().min(1).optional(),
  senderId: z.string().min(1),
  senderRole: z.nativeEnum(ParticipantRole),
  recipientId: z.string().min(1),
  recipientRole: z.nativeEnum(ParticipantRole),
  content: z.string().min(1).max(4000),
  kind: z.nativeEnum(MessageKind).default(MessageKind.TEXT),
  confirmation: z.nativeEnum(ConfirmationDecision).optional(),
  idempotencyKey: z.string().min(8).max(200).optional(),
});

export const toolInputSchemas = {
  getTripContext: z
    .object({
      driverOrderId: z.string().min(1).optional(),
      orderId: z.string().min(1).optional(),
      include: z.array(tripContextSectionSchema).max(8).optional(),
    })
    .refine(
      (value) => Boolean(value.driverOrderId) !== Boolean(value.orderId),
      {
        message: 'Provide exactly one of driverOrderId or orderId',
      },
    ),
  searchTrips: z.object({
    driverId: z.string().min(1).optional(),
    workerId: z.string().min(1).optional(),
    customerId: z.string().min(1).optional(),
    statuses: z.array(z.nativeEnum(DriverOrderStatus)).optional(),
    ...dateRangeFields,
    limit: z.number().int().min(1).max(50).default(20),
  }),
  searchMessages: z.object({
    participantId: z.string().min(1).optional(),
    participantIds: z.array(z.string().min(1)).min(1).max(50).optional(),
    driverOrderId: z.string().min(1).optional(),
    incidentId: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    ...dateRangeFields,
    limit: z.number().int().min(1).max(100).default(20),
  }),
  searchIncidents: z.object({
    participantId: z.string().min(1).optional(),
    driverId: z.string().min(1).optional(),
    statuses: z.array(z.nativeEnum(IncidentStatus)).optional(),
    categories: z.array(z.nativeEnum(IncidentCategory)).optional(),
    ...dateRangeFields,
    limit: z.number().int().min(1).max(50).default(20),
  }),
  getResolutionOptions: z
    .object({
      incidentId: z.string().min(1),
      driverOrderId: z.string().min(1),
      actionTypes: z
        .array(z.enum(['RESCHEDULE_TRIP', 'REASSIGN_DRIVER', 'UPDATE_ROUTE']))
        .optional(),
      routeRequest: z.object({ returnToStopId: z.string().min(1) }).optional(),
      constraints: resolutionConstraintsSchema.optional(),
      selectedOptionToken: z.string().min(20).optional(),
      idempotencyKey: z.string().min(8).max(200).optional(),
    })
    .refine(
      (value) => !value.selectedOptionToken || Boolean(value.idempotencyKey),
      {
        message: 'idempotencyKey is required when selecting an option',
      },
    ),
  sendMessage: sendMessageSchema,
  sendMessages: sendMessageSchema
    .partial()
    .required({ senderId: true, senderRole: true })
    .extend({
      kind: z.nativeEnum(MessageKind).optional(),
      messages: z
        .array(
          sendMessageSchema
            .omit({ incidentId: true, senderId: true, senderRole: true })
            .strict(),
        )
        .min(1)
        .max(10)
        .optional(),
    })
    .superRefine((input, ctx) => {
      if (!input.messages) {
        const single = sendMessageSchema.safeParse(input);
        if (!single.success) {
          for (const issue of single.error.issues) {
            ctx.addIssue({
              code: 'custom',
              path: issue.path,
              message: issue.message,
            });
          }
        }
      } else if (
        input.recipientId !== undefined ||
        input.recipientRole !== undefined ||
        input.content !== undefined ||
        input.actionRequestId !== undefined ||
        input.driverOrderId !== undefined ||
        input.kind !== undefined ||
        input.confirmation !== undefined ||
        input.idempotencyKey !== undefined
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Supply per-message fields inside messages for a batch.',
        });
      }
    }),
  executeTripAction: z.object({
    actionRequestId: z.string().min(1),
  }),
  requestRefund: z
    .object({
      incidentId: z.string().min(1),
      paymentId: z.string().min(1).optional(),
      orderId: z.string().min(1).optional(),
      reason: z.string().min(1).max(2000),
      evidenceRefs: z.array(z.string().min(1)).min(1),
      idempotencyKey: z.string().min(8).max(200),
      expiresAt: isoDateTime.optional(),
    })
    .refine((value) => value.paymentId || value.orderId, {
      message: 'paymentId or orderId is required',
    }),
  escalateIncident: z.object({
    incidentId: z.string().min(1),
    reason: z.string().min(1).max(2000),
    findings: z.array(z.string().min(1)).default([]),
    evidenceRefs: z.array(z.string().min(1)).default([]),
    idempotencyKey: z.string().min(8).max(200),
  }),
};
