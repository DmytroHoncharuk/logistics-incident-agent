import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  ActionStatus,
  DriverOrderStatus,
  ParticipantRole,
  Prisma,
} from '@prisma/client';
import { z, ZodError } from 'zod';
import { tripActionEnvelopeSchema, tripContextSectionSchema } from '../domain/action.schemas';
import { DomainError } from '../domain/domain-error';
import { AGENT_ID } from '../agent/agent.prompt';
import {
  GeoPoint,
  GpsAnalysis,
  GpsRelevantEvent,
  GpsSample,
  GpsTarget,
  RequiredConfirmation,
  ResolutionConstraints,
  ResolutionOption,
  ResolutionOptionRequest,
  ResolutionOptionsResult,
  TripActionPayload,
  TripSearchFilters,
} from '../domain/domain.types';
import { distanceMeters } from '../domain/geo';
import { IncidentService } from '../incidents/incident.service';
import { MessagingService } from '../messaging/messaging.service';
import { PrismaService } from '../prisma/prisma.service';

const GPS_MAX_ACCURACY_METERS = 100;
const GEOFENCE_METERS = 100;
const GPS_MAX_GAP_SECONDS = 300;
const DEFAULT_TRANSFER_MINUTES = 10;
const ROUTE_METERS_PER_MINUTE = 500;
const OPTION_TTL_MINUTES = 15;
const REPLACEMENT_GPS_MAX_AGE_MINUTES = 15;
const ROUTE_GPS_MAX_AGE_MINUTES = 5;
const ROUTE_APPROVAL_MINUTES = 5;
const OPERATIONS_MANAGER: RequiredConfirmation = {
  id: 'OPERATIONS_MANAGER',
  role: ParticipantRole.MANAGER,
};

type ResolutionTrip = Prisma.DriverOrderGetPayload<{
  include: {
    stops: true;
    items: true;
    vehicle: true;
    events: true;
  };
}>;

interface StoredConstraints {
  latestArrivalAt?: string;
  minimumTransferMinutes?: number;
}

interface PendingOption {
  incidentId: string;
  driverOrderId: string;
  optionId: string;
  expiresAt: string;
  action: TripActionPayload;
  constraints: StoredConstraints;
  requiredRecipients: RequiredConfirmation[];
  summary: string;
  tripBaseline: string;
}

interface ActionEnvelope {
  version: 1;
  optionId: string;
  incidentId: string;
  action: TripActionPayload;
  constraints: StoredConstraints;
  requiredRecipients: RequiredConfirmation[];
  selectedAt: string;
  tripBaseline?: string;
}

@Injectable()
export class LogisticsService {
  // Ephemeral discovery options; selected actions are persisted in PostgreSQL.
  private readonly options = new Map<string, PendingOption>();
  constructor(
    private readonly prisma: PrismaService,
    private readonly incidents: IncidentService,
    private readonly messaging: MessagingService,
  ) {}

  async getTripContext(reference: {
    driverOrderId?: string;
    orderId?: string;
    include?: z.infer<typeof tripContextSectionSchema>[];
    scope?: Prisma.DriverOrderWhereInput;
    paymentScope?: Prisma.PaymentWhereInput;
  }) {
    if (Boolean(reference.driverOrderId?.trim()) === Boolean(reference.orderId?.trim())) {
      throw new DomainError('INVALID_TRIP_REFERENCE', 'Provide exactly one non-empty trip or order ID.');
    }
    const { include } = reference;
    const full = include === undefined;
    const wants = (section: z.infer<typeof tripContextSectionSchema>) =>
      full || include.includes(section);
    const gps = wants('gps');
    const schedule = wants('schedule') || gps;
    const items = wants('items');
    const payments = wants('payments');
    const trips = await this.prisma.driverOrder.findMany({
      where: { AND: [
        ...(reference.scope ? [reference.scope] : []),
        reference.driverOrderId?.trim()
          ? { id: reference.driverOrderId.trim() }
          : { items: { some: { orderId: reference.orderId!.trim() } } },
      ] },
      select: {
        id: true,
        status: true,
        scheduledStartAt: schedule,
        scheduledEndAt: schedule,
        driver: wants('driver') && { select: { id: true, status: true } },
        vehicle: wants('vehicle') && { select: { id: true, plateNumber: true, capacity: true } },
        stops: wants('stops') || gps ? { orderBy: { sequence: 'asc' } } : false,
        items: items || payments ? {
          include: { order: { select: {
            status: items,
            customerId: items,
            payments: payments && { where: reference.paymentScope, orderBy: { createdAt: 'asc' } },
          } } },
        } : undefined,
        events: wants('events') || gps ? { orderBy: { occurredAt: 'asc' } } : false,
        locations: gps && { orderBy: { recordedAt: 'asc' } },
      },
      take: 2,
    });
    if (!trips.length) throw new DomainError('TRIP_NOT_FOUND', 'Trip was not found.');
    if (trips.length > 1) throw new DomainError('AMBIGUOUS_TRIP_REFERENCE', 'Use driverOrderId.');
    const trip = trips[0];
    // Prisma's inferred item type drops the nested order for conditional selects.
    const tripItems = trip.items as Prisma.DriverOrderItemGetPayload<{
      include: { order: { select: { status: true; customerId: true; payments: true } } };
    }>[];
    return {
      id: trip.id, status: trip.status,
      ...(wants('schedule') && {
        schedule: { startAt: trip.scheduledStartAt, endAt: trip.scheduledEndAt },
      }),
      ...(wants('driver') && { driver: trip.driver }),
      ...(wants('vehicle') && { vehicle: trip.vehicle }),
      ...(wants('stops') && { stops: trip.stops }),
      ...(items && {
        items: tripItems.map(({ order, ...item }) => ({
          ...item,
          order: {
            id: item.orderId,
            status: order.status,
            customerId: order.customerId,
            ...(full && { payments: order.payments }),
          },
        })),
      }),
      ...(payments && !full && {
        payments: [...new Map(tripItems.flatMap(({ order }) =>
          order.payments.map((payment) => [payment.id, payment] as const),
        )).values()],
      }),
      ...(wants('events') && { events: trip.events }),
      ...(gps && {
        gps: trip.locations.length ? this.analyzeGps(trip.locations, trip.stops, trip.events, {
          startAt: new Date(Math.min(trip.scheduledStartAt.getTime(), trip.events[0]?.occurredAt.getTime() ?? Infinity)),
          endAt: new Date(Math.max(trip.scheduledEndAt.getTime(), trip.events.at(-1)?.occurredAt.getTime() ?? -Infinity)),
        }) : {
          sampleCount: 0,
          usableSampleCount: 0,
          coverage: 'NONE' as const,
          limitations: ['No GPS samples were recorded for this trip.'],
        },
      }),
    };
  }

  async searchTrips(filters: TripSearchFilters & { scope?: Prisma.DriverOrderWhereInput }) {
    return this.prisma.driverOrder.findMany({
      where: {
        AND: filters.scope,
        ...(filters.driverId ? { driverId: filters.driverId } : {}),
        ...(filters.workerId || filters.customerId ? {
          items: { some: {
            ...(filters.workerId ? { workerId: filters.workerId } : {}),
            ...(filters.customerId ? { order: { customerId: filters.customerId } } : {}),
          } },
        } : {}),
        ...(filters.statuses?.length ? { status: { in: filters.statuses } } : {}),
        ...(filters.from || filters.to ? {
          scheduledStartAt: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) },
        } : {}),
      },
      select: {
        id: true, driverId: true, status: true,
        scheduledStartAt: true, scheduledEndAt: true,
        items: { select: { orderId: true, workerId: true, status: true } },
      },
      orderBy: { scheduledStartAt: 'desc' },
      take: Math.min(filters.limit ?? 20, 100),
    });
  }

  analyzeGps(
    samples: GpsSample[], targets: GpsTarget[], events: GpsRelevantEvent[] = [],
    observationPeriod?: { startAt: Date; endAt: Date },
  ): GpsAnalysis {
    const period = observationPeriod ?? this.inferObservationPeriod(targets);
    const accurate = samples.filter(s => s.accuracyMeters >= 0 && s.accuracyMeters <= GPS_MAX_ACCURACY_METERS);
    const usable = accurate.filter(s => !period || (s.recordedAt >= period.startAt && s.recordedAt <= period.endAt))
      .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
    const gaps = this.coverageGaps(usable, period);
    const maximumGapSeconds = gaps.length ? Math.max(...gaps) : null;
    const boundaryCovered = !!period && usable.length >= 2 && gaps[0] <= GPS_MAX_GAP_SECONDS && gaps.at(-1)! <= GPS_MAX_GAP_SECONDS;
    const coverage = !usable.length ? 'NONE' : usable.length < 2 ? 'INSUFFICIENT'
      : boundaryCovered && maximumGapSeconds! <= GPS_MAX_GAP_SECONDS ? 'GOOD' : 'PARTIAL';
    const limitations = ['GPS samples do not prove continuous presence, passenger presence or conversation content. Observed durations are estimates between consecutive samples.'];
    if (accurate.length !== samples.length) limitations.push('Low-accuracy samples were excluded.');
    if (coverage !== 'GOOD') limitations.push('GPS does not continuously cover the relevant observation period.');
    return {
      sampleCount: samples.length, usableSampleCount: usable.length, coverage,
      firstRecordedAt: usable[0]?.recordedAt.toISOString() ?? null,
      lastRecordedAt: usable.at(-1)?.recordedAt.toISOString() ?? null,
      maximumGapSeconds,
      observationPeriod: period ? {
        startAt: period.startAt.toISOString(), endAt: period.endAt.toISOString(),
        durationSeconds: Math.round((period.endAt.getTime() - period.startAt.getTime()) / 1000), boundaryCovered,
      } : null,
      totalObservedDistanceMeters: usable.slice(1).reduce((sum, s, i) => sum + distanceMeters(usable[i], s), 0),
      targets: targets.map(target => this.analyzeTarget(target, usable, events)), limitations,
    };
  }

  async getResolutionOptions(
    input: ResolutionOptionRequest,
    now = new Date(),
  ): Promise<ResolutionOptionsResult> {
    const incident = await this.prisma.incident.findUnique({
      where: { id: input.incidentId },
      select: { id: true, driverOrderId: true, status: true },
    });
    if (!incident) {
      throw new DomainError('INCIDENT_NOT_FOUND', 'Incident was not found.');
    }
    if (
      incident.driverOrderId !== input.driverOrderId
    ) {
      throw new DomainError(
        'INCIDENT_TRIP_MISMATCH',
        'The incident is linked to a different trip.',
      );
    }
    if (['RESOLVED', 'ESCALATED', 'FAILED'].includes(incident.status)) {
      throw new DomainError('INCIDENT_NOT_ACTIVE', 'Incident is not active.');
    }
    if (input.selectedOptionToken) {
      return this.selectResolutionOption(input, now);
    }
    const trip = await this.loadResolutionTrip(input.driverOrderId);
    const options = await this.discoverOptions(input, trip, now);
    return {
      options,
      missingInformation:
        options.length > 0
          ? []
          : [
              'No feasible alternative matches the current state and constraints.',
            ],
      selectedActionRequestId: null,
    };
  }

  async executeTripAction(actionRequestId: string, now?: Date) {
    const outcome = await this.prisma.$transaction(async tx => {
      const request = await tx.actionRequest.findUnique({ where: { id: actionRequestId }, include: { incident: true } });
      if (!request) throw new DomainError('ACTION_NOT_FOUND', 'Action request was not found.');
      if (!['RESCHEDULE_TRIP', 'REASSIGN_DRIVER', 'UPDATE_ROUTE'].includes(request.type)) {
        throw new DomainError('INVALID_ACTION_TYPE', 'Only trip actions can be executed by this tool.');
      }
      const response = (result: Prisma.JsonValue | Prisma.InputJsonObject | null, idempotentReplay: boolean) => ({
        actionRequestId, status: ActionStatus.EXECUTED, result, idempotentReplay,
      });
      if (request.status === ActionStatus.EXECUTED) return response(request.result, true);

      const obsolete = async (status: 'FAILED' | 'EXPIRED', error: DomainError) => {
        await tx.actionRequest.update({ where: { id: request.id }, data: { status, result: { code: error.code, message: error.message } } });
        return { error };
      };
      const executionTime = now ?? new Date();
      if (
        request.status === ActionStatus.EXPIRED ||
        (request.expiresAt && request.expiresAt <= executionTime &&
          (request.status === ActionStatus.APPROVED || request.status === ActionStatus.PENDING_CONFIRMATION))
      ) {
        const error = new DomainError('ACTION_EXPIRED', 'Action request expired.');
        return request.status === ActionStatus.EXPIRED ? { error } : obsolete(ActionStatus.EXPIRED, error);
      }
      if (request.status === ActionStatus.FAILED) throw new DomainError('ACTION_NO_LONGER_FEASIBLE', 'Action is no longer feasible. A new proposal and confirmations are required.');
      if (request.status !== ActionStatus.APPROVED) throw new DomainError('CONFIRMATION_REQUIRED', 'Action is not approved.');
      if (['RESOLVED', 'ESCALATED', 'FAILED'].includes(request.incident.status)) {
        return obsolete(ActionStatus.FAILED, new DomainError('INCIDENT_NOT_ACTIVE', 'Incident is not active.'));
      }
      const envelope = this.parseActionEnvelope(request.payload);
      if (envelope.incidentId !== request.incidentId || envelope.action.type !== request.type ||
          (request.incident.driverOrderId && request.incident.driverOrderId !== envelope.action.driverOrderId)) {
        throw new DomainError('INVALID_ACTION_PAYLOAD', 'Action context mismatch.');
      }
      const trip = await this.loadResolutionTrip(envelope.action.driverOrderId, tx);
      try {
        this.assertRequiredRecipients(request.requiredRecipients, this.requiredApprovers(envelope.action, trip.items), envelope.requiredRecipients);
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        return obsolete(ActionStatus.FAILED, error);
      }
      if (envelope.tripBaseline !== this.tripBaseline(trip)) {
        return obsolete(ActionStatus.FAILED, new DomainError('ACTION_NO_LONGER_FEASIBLE', 'The approved trip baseline is unavailable or changed. A new proposal and confirmations are required.'));
      }
      const confirmation = await this.messaging.validateActionConfirmations(actionRequestId, executionTime, tx);
      if (!confirmation.valid) throw new DomainError('CONFIRMATION_REQUIRED', 'Explicit approvals are missing or invalid.', {
        missing: confirmation.missing, rejectedBy: confirmation.rejectedBy,
      });
      const checkedAt = now ?? new Date();
      if (request.expiresAt && request.expiresAt <= checkedAt) {
        return obsolete(ActionStatus.EXPIRED, new DomainError('ACTION_EXPIRED', 'Action request expired.'));
      }
      const assessment = await this.assessAction(envelope.action, trip, this.deserializeConstraints(envelope.constraints), checkedAt, tx);
      if (!assessment.feasible) {
        return obsolete(ActionStatus.FAILED, new DomainError('ACTION_NO_LONGER_FEASIBLE', 'A new proposal and confirmations are required.', { reasons: assessment.reasons }));
      }
      if (request.expiresAt && request.expiresAt <= (now ?? new Date())) {
        return obsolete(ActionStatus.EXPIRED, new DomainError('ACTION_EXPIRED', 'Action request expired.'));
      }
      let result = await this.applyAction(tx, envelope.action, trip, checkedAt);
      if (envelope.action.type !== 'REASSIGN_DRIVER') {
        const content = envelope.action.type === 'UPDATE_ROUTE'
          ? `The route update for trip ${trip.id} was saved. Estimated destination arrival is ${assessment.proposedSchedule.endAt}. The trip is still in progress.`
          : `Trip ${trip.id} was rescheduled. The new scheduled trip start is ${assessment.proposedSchedule.startAt} and estimated destination arrival is ${assessment.proposedSchedule.endAt}.`;
        const recipients = [
          ...(trip.driverId ? [{ id: trip.driverId, role: ParticipantRole.DRIVER }] : []),
          ...envelope.requiredRecipients,
        ];
        const notices = await Promise.all(recipients.map(async recipient => {
          const { message } = await this.messaging.sendMessage({
            incidentId: request.incidentId,
            driverOrderId: trip.id,
            actionRequestId: request.id,
            senderId: AGENT_ID,
            senderRole: ParticipantRole.AGENT,
            recipientId: recipient.id,
            recipientRole: recipient.role,
            content,
            idempotencyKey: `trip-update:${request.id}:${recipient.role}:${recipient.id}`,
          }, false, tx);
          return { messageId: message.id, recipientId: recipient.id, recipientRole: recipient.role };
        }));
        result = { ...result, notices };
      }
      await tx.actionRequest.update({ where: { id: request.id }, data: { status: ActionStatus.EXECUTED, result, executedAt: checkedAt } });
      return response(result, false);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if ('error' in outcome) throw outcome.error;
    return outcome;
  }

  async findScheduleConflicts(input: {
    driverOrderId: string;
    driverId: string;
    startAt: Date;
    endAt: Date;
    bufferMinutes?: number;
    client?: Prisma.TransactionClient;
  }) {
    const client = input.client ?? this.prisma;
    return client.driverOrder.findMany({
      where: {
        id: { not: input.driverOrderId },
        driverId: input.driverId,
        status: {
          in: [DriverOrderStatus.SCHEDULED, DriverOrderStatus.IN_PROGRESS],
        },
        scheduledStartAt: {
          lt: new Date(
            input.endAt.getTime() + (input.bufferMinutes ?? 0) * 60_000,
          ),
        },
        scheduledEndAt: {
          gt: new Date(
            input.startAt.getTime() - (input.bufferMinutes ?? 0) * 60_000,
          ),
        },
      },
      select: { id: true, scheduledStartAt: true, scheduledEndAt: true },
    });
  }

  private async discoverOptions(input: ResolutionOptionRequest, trip: ResolutionTrip, now: Date): Promise<ResolutionOption[]> {
    if (![DriverOrderStatus.SCHEDULED, DriverOrderStatus.IN_PROGRESS].some(status => status === trip.status)) return [];
    const types = input.actionTypes ?? ['RESCHEDULE_TRIP', 'REASSIGN_DRIVER', 'UPDATE_ROUTE'];
    const constraints = input.constraints ?? {};
    const options: ResolutionOption[] = [];
    if (types.includes('RESCHEDULE_TRIP')) options.push(...await this.generateRescheduleOptions(input, trip, constraints, now));
    if (types.includes('REASSIGN_DRIVER')) options.push(...await this.generateReassignmentOptions(input, trip, constraints, now));
    if (types.includes('UPDATE_ROUTE') && input.routeRequest) {
      const option = await this.generateRouteOption(input, trip, constraints, now);
      if (option) options.push(option);
    }
    return options;
  }

  private async generateRescheduleOptions(
    input: ResolutionOptionRequest, trip: ResolutionTrip, constraints: ResolutionConstraints, now: Date,
  ): Promise<ResolutionOption[]> {
    if (trip.status !== DriverOrderStatus.SCHEDULED) return [];
    const available = this.reportedAvailableAt(trip.events, now);
    const earliest = Math.max(now.getTime() + 60_000, trip.scheduledStartAt.getTime(),
      available ? available.getTime() + (constraints.minimumTransferMinutes ?? DEFAULT_TRANSFER_MINUTES) * 60_000 : 0);
    const actions: TripActionPayload[] = [0, 15, 30]
      .map(minutes => new Date(earliest + minutes * 60_000))
      .filter(start => start.getTime() !== trip.scheduledStartAt.getTime())
      .map(start => ({ type: 'RESCHEDULE_TRIP', driverOrderId: trip.id, newStartAt: start.toISOString() }));
    return this.feasibleOptions(input, trip, constraints, now, actions);
  }

  private async generateReassignmentOptions(
    input: ResolutionOptionRequest, trip: ResolutionTrip, constraints: ResolutionConstraints, now: Date,
  ): Promise<ResolutionOption[]> {
    if (trip.status !== DriverOrderStatus.SCHEDULED) return [];
    const drivers = await this.prisma.driver.findMany({
      where: { status: 'ACTIVE', ...(trip.driverId ? { id: { not: trip.driverId } } : {}) },
      select: { id: true }, orderBy: { id: 'asc' }, take: 10,
    });
    return this.feasibleOptions(input, trip, constraints, now, drivers.map(driver => ({
      type: 'REASSIGN_DRIVER', driverOrderId: trip.id, newDriverId: driver.id,
    })));
  }

  private async feasibleOptions(
    input: ResolutionOptionRequest, trip: ResolutionTrip, constraints: ResolutionConstraints,
    now: Date, actions: TripActionPayload[],
  ): Promise<ResolutionOption[]> {
    const options: ResolutionOption[] = [];
    for (const action of actions) {
      const assessment = await this.assessAction(action, trip, constraints, now);
      if (!assessment.feasible) continue;
      const summary = action.type === 'RESCHEDULE_TRIP' ? `Reschedule to ${action.newStartAt}.`
        : action.type === 'REASSIGN_DRIVER' ? `Reassign to driver ${action.newDriverId} using simulated availability checks.` : 'Update remaining route.';
      options.push(this.buildOption(input, trip, action, constraints, this.requiredApprovers(action, trip.items), summary, assessment, now));
    }
    return options;
  }

  private async generateRouteOption(
    input: ResolutionOptionRequest, trip: ResolutionTrip, constraints: ResolutionConstraints, now: Date,
  ): Promise<ResolutionOption | null> {
    if (trip.status !== DriverOrderStatus.IN_PROGRESS) return null;
    const completed = this.completedStopIds(trip, now);
    const past = trip.stops.filter(stop => completed.has(stop.id));
    const future = trip.stops.filter(stop => !completed.has(stop.id));
    const current = past.at(-1);
    const target = past.find(stop => stop.id === input.routeRequest?.returnToStopId);
    if (!current || !target || !future.length || future.some(stop => stop.sequence < current.sequence)) return null;
    const location = await this.latestRouteLocation(trip, now);
    if (!location) return null;
    const toPayload = (stop: ResolutionTrip['stops'][number]) => ({
      id: stop.id, sequence: stop.sequence, latitude: stop.latitude, longitude: stop.longitude,
      scheduledAt: stop.scheduledAt.toISOString(), ...(stop.address ? { address: stop.address } : {}),
    });
    const action: Extract<TripActionPayload, { type: 'UPDATE_ROUTE' }> = {
      type: 'UPDATE_ROUTE', driverOrderId: trip.id, completedStopIds: [...completed].sort(),
      stops: past.map(toPayload),
    };
    let cursor = now.getTime() + ROUTE_APPROVAL_MINUTES * 60_000;
    let previous = location;
    for (const [index, stop] of [target, ...future].entries()) {
      cursor += Math.max(1, Math.ceil(distanceMeters(previous, stop) / ROUTE_METERS_PER_MINUTE)) * 60_000;
      if (index > 0) cursor = Math.max(cursor, stop.scheduledAt.getTime());
      const data = { ...toPayload(stop), sequence: current.sequence + index + 1, scheduledAt: new Date(cursor).toISOString() };
      if (index === 0) {
        action.stops.push({ sequence: data.sequence, latitude: data.latitude, longitude: data.longitude, scheduledAt: data.scheduledAt, address: `Return waypoint for ${target.id}` });
      } else action.stops.push(data);
      previous = stop;
    }
    const result = await this.assessAction(action, trip, constraints, now);
    if (!result.feasible) return null;
    return this.buildOption(input, trip, action, constraints, this.requiredApprovers(action, trip.items),
      `Return through ${target.id}, then continue the remaining stops.`, result, now);
  }

  private async selectResolutionOption(
    input: ResolutionOptionRequest,
    now: Date,
  ): Promise<ResolutionOptionsResult> {
    if (!input.idempotencyKey) throw new DomainError('INVALID_ACTION_PAYLOAD', 'An idempotency key is required.');
    const existing = await this.prisma.actionRequest.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) {
      const envelope = this.parseActionEnvelope(existing.payload);
      if (existing.incidentId !== input.incidentId || envelope.optionId !== input.selectedOptionToken || envelope.action.driverOrderId !== input.driverOrderId) {
        throw new DomainError('OPTION_CONTEXT_MISMATCH', 'The idempotency key belongs to a different proposal.');
      }
      return { options: [], missingInformation: [], selectedActionRequestId: existing.id };
    }
    const token = this.getPendingOption(input.selectedOptionToken!);
    if (
      token.incidentId !== input.incidentId ||
      token.driverOrderId !== input.driverOrderId
    ) {
      throw new DomainError(
        'OPTION_CONTEXT_MISMATCH',
        'Selected option does not belong to this incident and trip.',
      );
    }
    const expiresAt = new Date(token.expiresAt);
    if (expiresAt <= now) {
      throw new DomainError('OPTION_EXPIRED', 'Selected option has expired.');
    }
    const trip = await this.loadResolutionTrip(input.driverOrderId);
    if (token.tripBaseline !== this.tripBaseline(trip)) {
      throw new DomainError('OPTION_NO_LONGER_FEASIBLE', 'The trip changed after option discovery.');
    }
    const constraints = this.deserializeConstraints(token.constraints);
    const required = this.requiredApprovers(token.action, trip.items);
    this.assertSameRecipients(required, token.requiredRecipients);
    const assessment = await this.assessAction(
      token.action,
      trip,
      constraints,
      now,
    );
    if (!assessment.feasible) {
      throw new DomainError(
        'OPTION_NO_LONGER_FEASIBLE',
        'Selected option is no longer feasible.',
        { reasons: assessment.reasons },
      );
    }
    const envelope: ActionEnvelope = {
      version: 1,
      optionId: token.optionId,
      incidentId: input.incidentId,
      action: token.action,
      constraints: token.constraints,
      requiredRecipients: required,
      selectedAt: now.toISOString(),
      tripBaseline: token.tripBaseline,
    };
    const created = await this.incidents.createActionRequest({
      incidentId: input.incidentId,
      type: token.action.type,
      payload: envelope as unknown as Prisma.InputJsonValue,
      requiredRecipients: required,
      idempotencyKey: input.idempotencyKey!,
      expiresAt,
    });
    if (created.idempotentReplay && (
      created.actionRequest.incidentId !== input.incidentId ||
      this.parseActionEnvelope(created.actionRequest.payload).optionId !== token.optionId
    )) {
      throw new DomainError('OPTION_CONTEXT_MISMATCH', 'The idempotency key belongs to a different proposal.');
    }
    return {
      options: [],
      missingInformation: [],
      selectedActionRequestId: created.actionRequest.id,
    };
  }

  private async assessAction(
    action: TripActionPayload, trip: ResolutionTrip, constraints: ResolutionConstraints,
    now: Date, client?: Prisma.TransactionClient,
  ): Promise<{ feasible: boolean; reasons: string[]; proposedSchedule: NonNullable<ResolutionOption['proposedSchedule']>; impact: ResolutionOption['impact'] }> {
    const reasons: string[] = [];
    const bufferMinutes = Math.max(DEFAULT_TRANSFER_MINUTES, constraints.minimumTransferMinutes ?? 0);
    let startAt = trip.scheduledStartAt;
    let endAt = trip.scheduledEndAt;
    let driverId = trip.driverId;
    let estimatedDistanceMeters: number | undefined;
    if (action.type === 'RESCHEDULE_TRIP') {
      startAt = new Date(action.newStartAt);
      endAt = new Date(startAt.getTime() + trip.scheduledEndAt.getTime() - trip.scheduledStartAt.getTime());
      const availableAt = this.reportedAvailableAt(trip.events, now);
      if (availableAt && startAt.getTime() < availableAt.getTime() + bufferMinutes * 60_000) reasons.push('Driver is not yet available.');
    } else if (action.type === 'REASSIGN_DRIVER') {
      driverId = action.newDriverId;
      // Demo availability: active driver, no active trip, and recent GPS within reach.
      // Do not treat an empty schedule as proof that a driver can reach the pickup.
      const db = client ?? this.prisma;
      const driver = await db.driver.findUnique({ where: { id: driverId } });
      if (!driver || driver.status !== 'ACTIVE' || driverId === trip.driverId) {
        reasons.push('Replacement driver is unavailable.');
      } else {
        const activeTrip = await db.driverOrder.findFirst({
          where: { driverId, status: DriverOrderStatus.IN_PROGRESS, scheduledStartAt: { lte: now } },
          select: { id: true },
        });
        const location = await db.driverLocation.findFirst({
          where: { driverId, accuracyMeters: { lte: GPS_MAX_ACCURACY_METERS },
            recordedAt: { gte: new Date(now.getTime() - REPLACEMENT_GPS_MAX_AGE_MINUTES * 60_000), lte: now } },
          orderBy: { recordedAt: 'desc' },
        });
        const pickup = trip.stops[0];
        const travelMinutes = pickup && location ? distanceMeters(location, pickup) / ROUTE_METERS_PER_MINUTE : Infinity;
        if (activeTrip || travelMinutes * 60_000 > startAt.getTime() - now.getTime()) {
          reasons.push('Replacement driver cannot be confirmed available at pickup.');
        }
      }
    } else {
      const location = await this.latestRouteLocation(trip, now, client);
      const route = this.validateRoute(action, trip, now, location);
      reasons.push(...route.reasons);
      endAt = route.endAt;
      estimatedDistanceMeters = route.distanceMeters;
    }
    if (action.type !== 'UPDATE_ROUTE' && (trip.status !== DriverOrderStatus.SCHEDULED || startAt <= now)) reasons.push('Only future scheduled trips can be changed.');
    if (!driverId) reasons.push('Trip has no assigned driver.');
    else {
      const conflicts = await this.findScheduleConflicts({ driverOrderId: trip.id, driverId, startAt, endAt, bufferMinutes, client });
      if (conflicts.length) reasons.push(`Driver schedule conflicts with: ${conflicts.map(c => c.id).join(', ')}.`);
    }
    if (constraints.latestArrivalAt && endAt > constraints.latestArrivalAt) reasons.push('Estimated arrival exceeds latest-arrival constraint.');
    return {
      feasible: !reasons.length, reasons,
      proposedSchedule: { startAt: startAt.toISOString(), endAt: endAt.toISOString(), estimatedDurationMinutes: Math.round((endAt.getTime() - startAt.getTime()) / 60_000) },
      impact: { delayMinutes: Math.round((endAt.getTime() - trip.scheduledEndAt.getTime()) / 60_000), ...(estimatedDistanceMeters === undefined ? {} : { estimatedDistanceMeters }) },
    };
  }

  private validateRoute(
    action: Extract<TripActionPayload, { type: 'UPDATE_ROUTE' }>,
    trip: ResolutionTrip,
    now: Date,
    location: GeoPoint | null,
  ): { reasons: string[]; endAt: Date; distanceMeters: number } {
    const reasons: string[] = [];
    if (trip.status !== DriverOrderStatus.IN_PROGRESS) {
      reasons.push('Only an in-progress trip can update its route.');
    }
    const currentCompleted = this.completedStopIds(trip, now);
    if (!this.sameStrings([...currentCompleted], action.completedStopIds)) {
      reasons.push('Completed-stop state changed after option discovery.');
    }
    const existingById = new Map(trip.stops.map((stop) => [stop.id, stop]));
    const proposedExistingIds = action.stops
      .filter((stop) => stop.id)
      .map((stop) => stop.id!);
    if (!this.sameStrings([...existingById.keys()], proposedExistingIds)) {
      reasons.push(
        'Every existing stop must remain in the route exactly once.',
      );
    }
    const sequences = action.stops.map((stop) => stop.sequence);
    if (new Set(sequences).size !== sequences.length) {
      reasons.push('Route stop sequences must be unique.');
    }
    const ordered = [...action.stops].sort(
      (left, right) => left.sequence - right.sequence,
    );
    for (const stop of ordered) {
      if (!stop.id || !currentCompleted.has(stop.id)) {
        if (new Date(stop.scheduledAt) <= now) reasons.push('Future stops must remain in the future.');
        if (stop.id) {
          const original = existingById.get(stop.id);
          if (!original || stop.latitude !== original.latitude || stop.longitude !== original.longitude) reasons.push('Existing stop coordinates cannot change.');
        }
        continue;
      }
      const original = existingById.get(stop.id);
      if (
        !original || stop.sequence !== original.sequence ||
        stop.latitude !== original.latitude ||
        stop.longitude !== original.longitude ||
        (stop.address ?? null) !== (original.address ?? null) ||
        new Date(stop.scheduledAt).getTime() !== original.scheduledAt.getTime()
      ) {
        reasons.push(`Completed stop ${stop.id} cannot be modified.`);
      }
    }
    const proposedSequence = new Map(
      ordered
        .filter((stop) => stop.id)
        .map((stop) => [stop.id!, stop.sequence]),
    );
    for (const item of trip.items) {
      const pickup = proposedSequence.get(item.pickupStopId);
      const dropoff = proposedSequence.get(item.dropoffStopId);
      if (pickup === undefined || dropoff === undefined || pickup >= dropoff) {
        reasons.push(
          `Route would invalidate pickup/drop-off order for ${item.id}.`,
        );
      }
    }
    const remaining = ordered.filter(stop => !stop.id || !currentCompleted.has(stop.id));
    if (!location) reasons.push('A fresh GPS sample for the assigned driver and trip is required.');
    if (!remaining.length) reasons.push('The proposal must contain a remaining stop.');
    let routeDistance = 0;
    let previous: GeoPoint | null = location;
    let previousTime = now.getTime();
    for (const current of remaining) {
      const currentTime = new Date(current.scheduledAt).getTime();
      if (!previous) {
        previous = current;
        previousTime = currentTime;
        continue;
      }
      const distance = distanceMeters(previous, current);
      routeDistance += distance;
      const minimumMinutes = Math.max(
        1,
        Math.ceil(distance / ROUTE_METERS_PER_MINUTE),
      );
      if (
        currentTime - previousTime < minimumMinutes * 60_000
      ) {
        reasons.push(
          'Route timing is shorter than the deterministic travel estimate.',
        );
      }
      previous = current;
      previousTime = currentTime;
    }
    return {
      reasons,
      endAt: new Date(ordered.at(-1)!.scheduledAt),
      distanceMeters: routeDistance,
    };
  }

  private async applyAction(
    transaction: Prisma.TransactionClient,
    action: TripActionPayload,
    trip: ResolutionTrip,
    now: Date,
  ): Promise<Prisma.InputJsonObject> {
    if (action.type === 'RESCHEDULE_TRIP') {
      const startAt = new Date(action.newStartAt);
      const durationMs =
        trip.scheduledEndAt.getTime() - trip.scheduledStartAt.getTime();
      const endAt = new Date(startAt.getTime() + durationMs);
      const shiftMs = startAt.getTime() - trip.scheduledStartAt.getTime();
      await transaction.driverOrder.update({
        where: { id: trip.id },
        data: { scheduledStartAt: startAt, scheduledEndAt: endAt },
      });
      for (const stop of trip.stops) {
        await transaction.driverOrderStop.update({
          where: { id: stop.id },
          data: { scheduledAt: new Date(stop.scheduledAt.getTime() + shiftMs) },
        });
      }
      await this.createActionEvent(
        transaction,
        trip.id,
        'BOOKING_RESCHEDULED',
        { startAt: startAt.toISOString(), endAt: endAt.toISOString() },
        now,
      );
      return {
        driverOrderId: trip.id,
        startAt: startAt.toISOString(),
        endAt: endAt.toISOString(),
      };
    }
    if (action.type === 'REASSIGN_DRIVER') {
      // MVP assumes the existing vehicle can be handed over to the replacement driver.
      await transaction.driverOrder.update({
        where: { id: trip.id },
        data: { driverId: action.newDriverId },
      });
      await this.createActionEvent(
        transaction,
        trip.id,
        'DRIVER_ASSIGNED',
        { previousDriverId: trip.driverId, driverId: action.newDriverId },
        now,
      );
      return { driverOrderId: trip.id, driverId: action.newDriverId };
    }
    const existing = action.stops.filter((stop) => stop.id);
    for (const stop of existing) {
      if (!action.completedStopIds.includes(stop.id!)) {
        await transaction.driverOrderStop.update({
          where: { id: stop.id! },
          data: { sequence: -stop.sequence },
        });
      }
    }
    for (const stop of existing) {
      if (!action.completedStopIds.includes(stop.id!)) {
        await transaction.driverOrderStop.update({
          where: { id: stop.id! },
          data: {
            sequence: stop.sequence,
            latitude: stop.latitude,
            longitude: stop.longitude,
            scheduledAt: new Date(stop.scheduledAt),
            address: stop.address,
          },
        });
      }
    }
    for (const stop of action.stops.filter((item) => !item.id)) {
      await transaction.driverOrderStop.create({
        data: {
          driverOrderId: trip.id,
          sequence: stop.sequence,
          latitude: stop.latitude,
          longitude: stop.longitude,
          scheduledAt: new Date(stop.scheduledAt),
          address: stop.address,
        },
      });
    }
    const endAt = new Date(
      [...action.stops]
        .sort((left, right) => left.sequence - right.sequence)
        .at(-1)!.scheduledAt,
    );
    await transaction.driverOrder.update({
      where: { id: trip.id },
      data: { scheduledEndAt: endAt },
    });
    await this.createActionEvent(
      transaction,
      trip.id,
      'ROUTE_UPDATED',
      { stopCount: action.stops.length, endAt: endAt.toISOString() },
      now,
    );
    return {
      driverOrderId: trip.id,
      updatedStops: action.stops.length,
      endAt: endAt.toISOString(),
    };
  }

  private buildOption(
    input: ResolutionOptionRequest,
    trip: ResolutionTrip,
    action: TripActionPayload,
    constraints: ResolutionConstraints,
    requiredRecipients: RequiredConfirmation[],
    summary: string,
    assessment: Pick<ResolutionOption, 'impact'> & { proposedSchedule: NonNullable<ResolutionOption['proposedSchedule']> },
    now: Date,
  ): ResolutionOption {
    for (const [id, option] of this.options) {
      if (new Date(option.expiresAt) <= now) this.options.delete(id);
    }
    const optionId = randomUUID();
    const completed = action.type === 'UPDATE_ROUTE' ? new Set(action.completedStopIds) : new Set<string>();
    const originalCutoff = Math.min(...trip.stops
      .filter(stop => !completed.has(stop.id) && stop.scheduledAt > now)
      .map(stop => stop.scheduledAt.getTime()));
    const proposedCutoff = action.type === 'UPDATE_ROUTE'
      ? Math.min(
        now.getTime() + ROUTE_APPROVAL_MINUTES * 60_000,
        ...action.stops.filter(stop => !stop.id || !completed.has(stop.id)).map(stop => Date.parse(stop.scheduledAt)),
      )
      : Date.parse(assessment.proposedSchedule.startAt);
    const expiresAt = new Date(Math.min(
      now.getTime() + OPTION_TTL_MINUTES * 60_000,
      originalCutoff,
      proposedCutoff,
      action.type === 'UPDATE_ROUTE' ? Infinity : trip.scheduledStartAt.getTime(),
    )).toISOString();
    this.options.set(optionId, {
      incidentId: input.incidentId, driverOrderId: input.driverOrderId,
      optionId, expiresAt, action, constraints: this.serializeConstraints(constraints),
      requiredRecipients, summary,
      tripBaseline: this.tripBaseline(trip),
    });
    return {
      optionId, optionToken: optionId, actionType: action.type, summary, action,
      ...assessment, requiresConfirmationFrom: requiredRecipients, validUntil: expiresAt,
    };
  }

  private tripBaseline(trip: ResolutionTrip): string {
    return createHash('sha256').update(JSON.stringify([
      trip.status, trip.driverId, trip.vehicleId, trip.scheduledStartAt, trip.scheduledEndAt,
      trip.stops.map(stop => [stop.id, stop.sequence, stop.scheduledAt, stop.latitude, stop.longitude, stop.address]),
    ])).digest('hex');
  }

  private async latestRouteLocation(trip: ResolutionTrip, now: Date, client: Prisma.TransactionClient = this.prisma) {
    if (!trip.driverId) return null;
    return client.driverLocation.findFirst({
      where: {
        driverOrderId: trip.id,
        driverId: trip.driverId,
        accuracyMeters: { gte: 0, lte: GPS_MAX_ACCURACY_METERS },
        recordedAt: { gte: new Date(now.getTime() - ROUTE_GPS_MAX_AGE_MINUTES * 60_000), lte: now },
      },
      orderBy: { recordedAt: 'desc' },
      select: { latitude: true, longitude: true },
    });
  }

  private requiredApprovers(
    action: TripActionPayload,
    items: ResolutionTrip['items'],
  ): RequiredConfirmation[] {
    if (action.type === 'REASSIGN_DRIVER') return [OPERATIONS_MANAGER];
    return [
      ...new Set(
        items
          .filter(item => !['CANCELLED', 'DROPPED_OFF', 'NO_SHOW'].includes(item.status))
          .map((item) => item.workerId),
      ),
    ].map((id) => ({ id, role: ParticipantRole.WORKER }));
  }

  private async loadResolutionTrip(
    id: string,
    client?: Prisma.TransactionClient,
  ): Promise<ResolutionTrip> {
    const db = client ?? this.prisma;
    const trip = await db.driverOrder.findUnique({
      where: { id },
      include: {
        stops: { orderBy: { sequence: 'asc' } },
        items: true,
        vehicle: true,
        events: { orderBy: { occurredAt: 'asc' } },
      },
    });
    if (!trip) throw new DomainError('TRIP_NOT_FOUND', 'Trip was not found.');
    return trip;
  }

  private completedStopIds(trip: ResolutionTrip, now: Date): Set<string> {
    const completed = new Set<string>();
    for (const stop of trip.stops) {
      const events = trip.events.filter(e => e.stopId === stop.id && e.occurredAt <= now);
      if (events.some(e => e.type === 'STOP_SKIPPED' && !e.itemId)) {
        completed.add(stop.id);
        continue;
      }
      const pickups = trip.items.filter(i => i.pickupStopId === stop.id && i.status !== 'CANCELLED');
      const dropoffs = trip.items.filter(i => i.dropoffStopId === stop.id && !['CANCELLED', 'NO_SHOW'].includes(i.status));
      const allPickups = pickups.every(i => events.some(e => e.itemId === i.id && ['PASSENGER_PICKED_UP', 'PASSENGER_NO_SHOW', 'STOP_SKIPPED'].includes(e.type)));
      const allDropoffs = dropoffs.every(i => events.some(e => e.itemId === i.id && e.type === 'PASSENGER_DROPPED_OFF'));
      if (pickups.length + dropoffs.length > 0 && allPickups && allDropoffs) completed.add(stop.id);
    }
    return completed;
  }

  private reportedAvailableAt(events: ResolutionTrip['events'], now: Date): Date | null {
    for (const event of [...events].reverse()) {
      if (
        event.type === 'DRIVER_DELAY_REPORTED' && event.occurredAt <= now &&
        event.metadata &&
        typeof event.metadata === 'object' &&
        !Array.isArray(event.metadata) &&
        typeof event.metadata.reportedAvailableAt === 'string'
      ) {
        const value = new Date(event.metadata.reportedAvailableAt);
        if (!Number.isNaN(value.getTime())) return value;
      }
    }
    return null;
  }

  private analyzeTarget(
    target: GpsTarget,
    samples: GpsSample[],
    events: GpsRelevantEvent[],
  ): GpsAnalysis['targets'][number] {
    const distances = samples
      .map((sample) => ({ sample, distance: distanceMeters(sample, target) }))
      .sort((left, right) => left.distance - right.distance);
    const inside = distances
      .filter((entry) => entry.distance <= GEOFENCE_METERS)
      .map((entry) => entry.sample)
      .sort(
        (left, right) => left.recordedAt.getTime() - right.recordedAt.getTime(),
      );
    let observedSeconds: number | null = null;
    if (inside.length >= 2) {
      observedSeconds = samples.slice(1).reduce((total, sample, index) => {
        const previous = samples[index];
        if (distanceMeters(previous, target) > GEOFENCE_METERS || distanceMeters(sample, target) > GEOFENCE_METERS) return total;
        const seconds = Math.round(
          (sample.recordedAt.getTime() - previous.recordedAt.getTime()) /
            1000,
        );
        return total + (seconds <= GPS_MAX_GAP_SECONDS ? seconds : 0);
      }, 0);
    }
    const relevantEvents = events.filter(event => event.stopId === target.id);
    return {
      targetId: target.id,
      nearestSampleId: distances[0]?.sample.id ?? null,
      nearestDistanceMeters: distances[0]?.distance ?? null,
      samplesWithinGeofence: inside.length,
      observedWithinGeofence: inside.length > 0,
      firstObservedAt: inside[0]?.recordedAt.toISOString() ?? null,
      lastObservedAt: inside.at(-1)?.recordedAt.toISOString() ?? null,
      observedPresenceDurationSeconds: observedSeconds,
      presenceEvidence:
        inside.length === 0
          ? 'NONE'
          : inside.length === 1
            ? 'SINGLE_SAMPLE'
            : 'OBSERVED_INTERVALS',
      eventDistances: relevantEvents.map((event) => {
        const nearest = [...samples].sort(
          (left, right) =>
            Math.abs(left.recordedAt.getTime() - event.occurredAt.getTime()) -
            Math.abs(right.recordedAt.getTime() - event.occurredAt.getTime()),
        )[0];
        const offset = nearest
          ? Math.round(
              Math.abs(
                nearest.recordedAt.getTime() - event.occurredAt.getTime(),
              ) / 1000,
            )
          : null;
        return {
          eventId: event.id,
          eventTime: event.occurredAt.toISOString(),
          sampleId: nearest?.id ?? null,
          sampleTime: nearest?.recordedAt.toISOString() ?? null,
          timeOffsetSeconds: offset,
          distanceMeters: nearest ? distanceMeters(nearest, target) : null,
          reliable: offset !== null && offset <= 60,
        };
      }),
    };
  }

  private inferObservationPeriod(
    targets: GpsTarget[],
  ): { startAt: Date; endAt: Date } | undefined {
    if (targets.length === 0) return undefined;
    const times = targets.map((target) => target.scheduledAt.getTime());
    return {
      startAt: new Date(Math.min(...times)),
      endAt: new Date(Math.max(...times)),
    };
  }

  private coverageGaps(
    samples: GpsSample[],
    period?: { startAt: Date; endAt: Date },
  ): number[] {
    if (samples.length === 0) return [];
    const gaps = samples
      .slice(1)
      .map((sample, index) =>
        Math.round(
          (sample.recordedAt.getTime() - samples[index].recordedAt.getTime()) /
            1000,
        ),
      );
    if (period) {
      gaps.unshift(
        Math.round(
          (samples[0].recordedAt.getTime() - period.startAt.getTime()) / 1000,
        ),
      );
      gaps.push(
        Math.round(
          (period.endAt.getTime() - samples.at(-1)!.recordedAt.getTime()) /
            1000,
        ),
      );
    }
    return gaps;
  }

  private createActionEvent(
    transaction: Prisma.TransactionClient,
    driverOrderId: string,
    type: 'BOOKING_RESCHEDULED' | 'DRIVER_ASSIGNED' | 'ROUTE_UPDATED',
    metadata: Prisma.InputJsonObject,
    occurredAt: Date,
  ): Promise<unknown> {
    return transaction.driverOrderEvent.create({
      data: {
        driverOrderId,
        type,
        actorType: 'AGENT',
        source: 'BACKEND',
        occurredAt,
        metadata,
      },
    });
  }

  private parseActionEnvelope(value: Prisma.JsonValue): ActionEnvelope {
    try {
      return tripActionEnvelopeSchema.parse(value);
    } catch (error) {
      if (error instanceof ZodError) {
        throw new DomainError(
          'INVALID_ACTION_PAYLOAD',
          'Stored action payload is invalid.',
          { issues: error.issues },
        );
      }
      throw error;
    }
  }

  private getPendingOption(token: string): PendingOption {
    const option = this.options.get(token);
    if (!option) throw new DomainError('INVALID_OPTION_TOKEN', 'Discover resolution options again.');
    return option;
  }

  private serializeConstraints(
    constraints: ResolutionConstraints,
  ): StoredConstraints {
    return {
      ...(constraints.latestArrivalAt
        ? { latestArrivalAt: constraints.latestArrivalAt.toISOString() }
        : {}),
      ...(constraints.minimumTransferMinutes === undefined
        ? {}
        : { minimumTransferMinutes: constraints.minimumTransferMinutes }),
    };
  }

  private deserializeConstraints(
    constraints: StoredConstraints,
  ): ResolutionConstraints {
    return {
      ...(constraints.latestArrivalAt
        ? { latestArrivalAt: new Date(constraints.latestArrivalAt) }
        : {}),
      ...(constraints.minimumTransferMinutes === undefined
        ? {}
        : { minimumTransferMinutes: constraints.minimumTransferMinutes }),
    };
  }

  private assertRequiredRecipients(
    stored: Prisma.JsonValue,
    current: RequiredConfirmation[],
    envelope: RequiredConfirmation[],
  ): void {
    if (!Array.isArray(stored)) {
      throw new DomainError('INVALID_ACTION_DATA', 'Approver data is invalid.');
    }
    const storedRecipients = stored as unknown as RequiredConfirmation[];
    this.assertSameRecipients(current, envelope);
    this.assertSameRecipients(current, storedRecipients);
  }

  private assertSameRecipients(
    expected: RequiredConfirmation[],
    actual: RequiredConfirmation[],
  ): void {
    const keys = (items: RequiredConfirmation[]) =>
      items.map((item) => `${item.role}:${item.id}`).sort();
    if (!this.sameStrings(keys(expected), keys(actual))) {
      throw new DomainError(
        'APPROVERS_CHANGED',
        'Required approvers changed; rediscover the option.',
      );
    }
  }

  private sameStrings(left: string[], right: string[]): boolean {
    return left.length === right.length && JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
  }
}
