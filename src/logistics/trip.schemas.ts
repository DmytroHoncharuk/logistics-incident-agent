import { z } from 'zod';
import { isoDateTime } from '../common/date-time.schema';
import { requiredConfirmationSchema } from '../messaging/message.schemas';

const coordinate = z.number().finite();

const rescheduleTripSchema = z.object({
  type: z.literal('RESCHEDULE_TRIP'),
  driverOrderId: z.string().min(1),
  newStartAt: isoDateTime,
});

const reassignDriverSchema = z.object({
  type: z.literal('REASSIGN_DRIVER'),
  driverOrderId: z.string().min(1),
  newDriverId: z.string().min(1),
  newVehicleId: z.string().min(1).optional(),
});

const updateRouteSchema = z.object({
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

const tripActionSchema = z.discriminatedUnion('type', [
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
  requiredRecipients: z.array(requiredConfirmationSchema),
  selectedAt: isoDateTime,
  tripBaseline: z.string().optional(),
});

export const tripActionTypeSchema = z.enum([
  rescheduleTripSchema.shape.type.value,
  reassignDriverSchema.shape.type.value,
  updateRouteSchema.shape.type.value,
]);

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

export type TripActionPayload = z.infer<typeof tripActionSchema>;
export type ActionEnvelope = z.infer<typeof tripActionEnvelopeSchema>;
export type TripContextSection = z.infer<typeof tripContextSectionSchema>;
