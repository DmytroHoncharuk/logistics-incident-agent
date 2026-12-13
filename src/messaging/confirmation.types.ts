import type { ActionStatus, ConfirmationDecision } from '@prisma/client';
import type { z } from 'zod';
import type { requiredConfirmationSchema } from './message.schemas';

export type RequiredConfirmation = z.infer<typeof requiredConfirmationSchema>;

export interface RecordedConfirmation extends RequiredConfirmation {
  decision: ConfirmationDecision;
  messageId: string;
  confirmedAt: string;
}

export interface ConfirmationState {
  valid: boolean;
  status: ActionStatus;
  missing: RequiredConfirmation[];
  rejectedBy: RequiredConfirmation[];
  confirmations: RecordedConfirmation[];
}
