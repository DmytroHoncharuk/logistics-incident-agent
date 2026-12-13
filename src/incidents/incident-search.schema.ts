import { IncidentCategory, IncidentStatus } from '@prisma/client';
import { z } from 'zod';
import { dateRangeFields } from '../common/date-time.schema';

export const incidentSearchSchema = z.object({
  participantId: z.string().min(1).optional(),
  driverId: z.string().min(1).optional(),
  statuses: z.array(z.nativeEnum(IncidentStatus)).optional(),
  categories: z.array(z.nativeEnum(IncidentCategory)).optional(),
  ...dateRangeFields,
  limit: z.number().int().min(1).max(50).default(20),
});
