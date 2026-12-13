import {
  ConfirmationDecision,
  MessageKind,
  ParticipantRole,
} from '@prisma/client';
import { z } from 'zod';

export const requiredConfirmationSchema = z.object({
  id: z.string().min(1),
  role: z.nativeEnum(ParticipantRole),
});

export const sendMessageSchema = z.object({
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
