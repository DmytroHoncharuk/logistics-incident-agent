import {
  ActionStatus,
  ActionType,
  ConfirmationDecision,
  DriverOrderStatus,
  IncidentCategory,
  IncidentStatus,
  ParticipantRole,
} from '@prisma/client';

export interface ParticipantReference {
  id: string;
  role: ParticipantRole;
}

export type RequiredConfirmation = ParticipantReference;

export interface RecordedConfirmation extends ParticipantReference {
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

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

export interface GpsSample extends GeoPoint {
  id: string;
  accuracyMeters: number;
  recordedAt: Date;
}

export interface GpsTarget extends GeoPoint {
  id: string;
  scheduledAt: Date;
}

export interface GpsRelevantEvent {
  id: string;
  occurredAt: Date;
  stopId?: string | null;
}

export interface GpsAnalysis {
  sampleCount: number;
  usableSampleCount: number;
  coverage: 'NONE' | 'INSUFFICIENT' | 'PARTIAL' | 'GOOD';
  firstRecordedAt: string | null;
  lastRecordedAt: string | null;
  maximumGapSeconds: number | null;
  observationPeriod: {
    startAt: string;
    endAt: string;
    durationSeconds: number;
    boundaryCovered: boolean;
  } | null;
  totalObservedDistanceMeters: number;
  targets: Array<{
    targetId: string;
    nearestSampleId: string | null;
    nearestDistanceMeters: number | null;
    samplesWithinGeofence: number;
    observedWithinGeofence: boolean;
    firstObservedAt: string | null;
    lastObservedAt: string | null;
    observedPresenceDurationSeconds: number | null;
    presenceEvidence: 'NONE' | 'SINGLE_SAMPLE' | 'OBSERVED_INTERVALS';
    eventDistances: Array<{
      eventId: string;
      eventTime: string;
      sampleId: string | null;
      sampleTime: string | null;
      timeOffsetSeconds: number | null;
      distanceMeters: number | null;
      reliable: boolean;
    }>;
  }>;
  limitations: string[];
}

export interface TripSearchFilters {
  driverId?: string;
  workerId?: string;
  customerId?: string;
  statuses?: DriverOrderStatus[];
  from?: Date;
  to?: Date;
  limit: number;
}

export type TripActionPayload =
  | {
      type: 'RESCHEDULE_TRIP';
      driverOrderId: string;
      newStartAt: string;
    }
  | {
      type: 'REASSIGN_DRIVER';
      driverOrderId: string;
      newDriverId: string;
      newVehicleId?: string;
    }
  | {
      type: 'UPDATE_ROUTE';
      driverOrderId: string;
      stops: Array<{
        id?: string;
        sequence: number;
        latitude: number;
        longitude: number;
        scheduledAt: string;
        address?: string;
      }>;
      completedStopIds: string[];
    };

export interface ResolutionConstraints {
  latestArrivalAt?: Date;
  minimumTransferMinutes?: number;
}

export interface ResolutionOptionRequest {
  incidentId: string;
  driverOrderId: string;
  constraints?: ResolutionConstraints;
  actionTypes?: Array<'RESCHEDULE_TRIP' | 'REASSIGN_DRIVER' | 'UPDATE_ROUTE'>;
  routeRequest?: { returnToStopId: string };
  selectedOptionToken?: string;
  idempotencyKey?: string;
}

export interface ResolutionOption {
  optionId: string;
  optionToken: string;
  actionType: ActionType;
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

export interface IncidentSearchFilters {
  participantId?: string;
  driverId?: string;
  statuses?: IncidentStatus[];
  categories?: IncidentCategory[];
  from?: Date;
  to?: Date;
  limit: number;
}
