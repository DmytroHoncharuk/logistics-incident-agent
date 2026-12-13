import { DriverOrderStatus, MessageKind } from '@prisma/client';
import { z } from 'zod';
import { dateRangeFields, isoDateTime } from '../common/date-time.schema';
import { incidentSearchSchema } from '../incidents/incident-search.schema';
import {
  resolutionConstraintsSchema,
  tripActionTypeSchema,
  tripContextSectionSchema,
} from '../logistics/trip.schemas';
import { sendMessageSchema } from '../messaging/message.schemas';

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
  searchIncidents: incidentSearchSchema,
  getResolutionOptions: z
    .object({
      incidentId: z.string().min(1),
      driverOrderId: z.string().min(1),
      actionTypes: z.array(tripActionTypeSchema).optional(),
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
