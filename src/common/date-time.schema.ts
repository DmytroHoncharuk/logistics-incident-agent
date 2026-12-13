import { z } from 'zod';

export const isoDateTime = z.string().datetime({ offset: true });

export const dateRangeFields = {
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
};
