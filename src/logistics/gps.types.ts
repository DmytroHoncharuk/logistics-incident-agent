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
