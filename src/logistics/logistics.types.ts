import type { DriverOrderStatus } from '@prisma/client';
import type { RequiredConfirmation } from '../messaging/confirmation.types';
import type { TripActionPayload } from './trip.schemas';

export interface TripSearchFilters {
  driverId?: string;
  workerId?: string;
  customerId?: string;
  statuses?: DriverOrderStatus[];
  from?: Date;
  to?: Date;
  limit: number;
}

export interface ResolutionConstraints {
  latestArrivalAt?: Date;
  minimumTransferMinutes?: number;
}

export interface ResolutionOptionRequest {
  incidentId: string;
  driverOrderId: string;
  constraints?: ResolutionConstraints;
  actionTypes?: TripActionPayload['type'][];
  routeRequest?: { returnToStopId: string };
  selectedOptionToken?: string;
  idempotencyKey?: string;
}

export interface ResolutionOption {
  optionId: string;
  optionToken: string;
  actionType: TripActionPayload['type'];
  summary: string;
  action: TripActionPayload;
  proposedSchedule?: {
    startAt: string;
    endAt: string;
    estimatedDurationMinutes: number;
  };
  impact?: {
    delayMinutes: number;
    estimatedDistanceMeters?: number;
  };
  requiresConfirmationFrom: RequiredConfirmation[];
  validUntil: string;
}

export interface ResolutionOptionsResult {
  options: ResolutionOption[];
  missingInformation: string[];
  selectedActionRequestId: string | null;
}
