import { Injectable } from '@nestjs/common';
import {
  ActionStatus,
  ActionType,
  IncidentStatus,
  Prisma,
} from '@prisma/client';
import { DomainError } from '../domain/domain-error';
import {
  IncidentSearchFilters,
  RequiredConfirmation,
} from '../domain/domain.types';
import { PrismaService } from '../prisma/prisma.service';

const ALLOWED_TRANSITIONS: Record<IncidentStatus, IncidentStatus[]> = {
  OPEN: [
    IncidentStatus.IN_PROGRESS,
    IncidentStatus.ESCALATED,
    IncidentStatus.FAILED,
  ],
  IN_PROGRESS: [
    IncidentStatus.WAITING_FOR_RESPONSE,
    IncidentStatus.RESOLVED,
    IncidentStatus.ESCALATED,
    IncidentStatus.FAILED,
  ],
  WAITING_FOR_RESPONSE: [
    IncidentStatus.IN_PROGRESS,
    IncidentStatus.ESCALATED,
    IncidentStatus.FAILED,
  ],
  RESOLVED: [],
  ESCALATED: [],
  FAILED: [IncidentStatus.IN_PROGRESS],
};

export interface CreateActionRequestInput {
  incidentId: string;
  type: ActionType;
  payload: Prisma.InputJsonValue;
  requiredRecipients: RequiredConfirmation[];
  idempotencyKey: string;
  expiresAt?: Date;
  immediatelyExecuted?: boolean;
  result?: Prisma.InputJsonValue;
}

export interface RefundRequestInput {
  incidentId: string;
  paymentId?: string;
  orderId?: string;
  reason: string;
  evidenceRefs: string[];
  idempotencyKey: string;
  expiresAt?: Date;
}

@Injectable()
export class IncidentService {
  constructor(private readonly prisma: PrismaService) {}

  async getIncident(id: string) {
    const incident = await this.prisma.incident.findUnique({
      where: { id },
      include: {
        driverOrder: true,
        messages: { orderBy: { createdAt: 'asc' } },
        actionRequests: { orderBy: { createdAt: 'asc' } },
        runs: {
          orderBy: { startedAt: 'desc' },
          take: 10,
          include: { toolExecutions: { orderBy: { createdAt: 'asc' } } },
        },
      },
    });
    if (!incident) {
      throw new DomainError('INCIDENT_NOT_FOUND', 'Incident was not found.');
    }
    return incident;
  }

  async getAgentContext(id: string) {
    const incident = await this.prisma.incident.findUnique({
      where: { id },
      select: {
        id: true,
        createdAt: true,
        reporterId: true,
        reporterRole: true,
        description: true,
        driverOrderId: true,
        categories: true,
        context: true,
        messages: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            createdAt: true,
            driverOrderId: true,
            actionRequestId: true,
            senderId: true,
            senderRole: true,
            recipientId: true,
            recipientRole: true,
            content: true,
            kind: true,
            confirmation: true,
          },
        },
        actionRequests: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            type: true,
            status: true,
            payload: true,
            requiredRecipients: true,
            confirmations: true,
            expiresAt: true,
          },
        },
        runs: {
          where: { status: 'COMPLETED', result: { not: Prisma.AnyNull } },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { result: true },
        },
      },
    });
    if (!incident) {
      throw new DomainError('INCIDENT_NOT_FOUND', 'Incident was not found.');
    }
    return incident;
  }

  async searchIncidents(filters: IncidentSearchFilters) {
    return this.prisma.incident.findMany({
      where: {
        ...(filters.participantId
          ? {
              OR: [
                { reporterId: filters.participantId },
                { messages: { some: { senderId: filters.participantId } } },
                { messages: { some: { recipientId: filters.participantId } } },
              ],
            }
          : {}),
        ...(filters.driverId
          ? { driverOrder: { driverId: filters.driverId } }
          : {}),
        ...(filters.statuses?.length
          ? { status: { in: filters.statuses } }
          : {}),
        ...(filters.categories?.length
          ? { categories: { hasSome: filters.categories } }
          : {}),
        ...(filters.from || filters.to
          ? {
              createdAt: {
                ...(filters.from ? { gte: filters.from } : {}),
                ...(filters.to ? { lte: filters.to } : {}),
              },
            }
          : {}),
      },
      include: { driverOrder: true },
      orderBy: { createdAt: 'desc' },
      take: filters.limit,
    });
  }

  async transitionState(
    incidentId: string,
    nextStatus: IncidentStatus,
    resolution?: Prisma.InputJsonValue,
  ) {
    return this.prisma.$transaction(
      async (transaction) => {
        const incident = await transaction.incident.findUnique({
          where: { id: incidentId },
        });
        if (!incident) {
          throw new DomainError(
            'INCIDENT_NOT_FOUND',
            'Incident was not found.',
          );
        }
        if (incident.status === nextStatus) return incident;
        if (!ALLOWED_TRANSITIONS[incident.status].includes(nextStatus)) {
          throw new DomainError(
            'INVALID_INCIDENT_TRANSITION',
            `Cannot transition incident from ${incident.status} to ${nextStatus}.`,
          );
        }
        return transaction.incident.update({
          where: { id: incidentId },
          data: {
            status: nextStatus,
            ...(resolution === undefined ? {} : { resolution }),
            resolvedAt:
              nextStatus === IncidentStatus.RESOLVED ? new Date() : null,
          },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async createActionRequest(input: CreateActionRequestInput) {
    const existing = await this.prisma.actionRequest.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existing) return { actionRequest: existing, idempotentReplay: true };

    const incident = await this.prisma.incident.findUnique({
      where: { id: input.incidentId },
    });
    if (!incident) {
      throw new DomainError('INCIDENT_NOT_FOUND', 'Incident was not found.');
    }
    if (
      incident.status === IncidentStatus.RESOLVED ||
      incident.status === IncidentStatus.ESCALATED
    ) {
      throw new DomainError(
        'INCIDENT_CLOSED',
        `Incident is already ${incident.status}.`,
      );
    }
    if (!input.immediatelyExecuted && input.requiredRecipients.length === 0) {
      throw new DomainError(
        'CONFIRMERS_REQUIRED',
        'A state-changing action requires at least one explicit confirmer.',
      );
    }

    try {
      const actionRequest = await this.prisma.actionRequest.create({
        data: {
          incidentId: input.incidentId,
          type: input.type,
          status: input.immediatelyExecuted
            ? ActionStatus.EXECUTED
            : ActionStatus.PENDING_CONFIRMATION,
          payload: input.payload,
          requiredRecipients:
            input.requiredRecipients as unknown as Prisma.InputJsonValue,
          confirmations: input.immediatelyExecuted ? [] : undefined,
          result: input.result,
          idempotencyKey: input.idempotencyKey,
          expiresAt: input.expiresAt,
          executedAt: input.immediatelyExecuted ? new Date() : undefined,
        },
      });
      return { actionRequest, idempotentReplay: false };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const replay = await this.prisma.actionRequest.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
        });
        if (replay) return { actionRequest: replay, idempotentReplay: true };
      }
      throw error;
    }
  }

  async createRefundRequest(input: RefundRequestInput) {
    const existing = await this.prisma.actionRequest.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existing) return { actionRequest: existing, idempotentReplay: true };

    const payment = await this.prisma.payment.findFirst({
      where: {
        ...(input.paymentId ? { id: input.paymentId } : {}),
        ...(input.orderId ? { orderId: input.orderId } : {}),
        type: { not: 'REFUND' },
        status: 'SUCCEEDED',
      },
      include: { refunds: true },
    });
    if (!payment) {
      throw new DomainError(
        'PAYMENT_NOT_FOUND',
        'No successful charge matching the supplied reference was found.',
      );
    }
    if (payment.refunds.some((refund) => refund.status === 'SUCCEEDED')) {
      throw new DomainError(
        'ALREADY_REFUNDED',
        'The payment already has a successful refund.',
      );
    }
    if (input.evidenceRefs.length === 0) {
      throw new DomainError(
        'EVIDENCE_REQUIRED',
        'A refund request requires evidence references.',
      );
    }
    return this.createActionRequest({
      incidentId: input.incidentId,
      type: ActionType.REQUEST_REFUND,
      payload: {
        paymentId: payment.id,
        orderId: payment.orderId,
        amount: payment.amount,
        currency: payment.currency,
        reason: input.reason,
        evidenceRefs: input.evidenceRefs,
        operation: 'REQUEST_ONLY',
      },
      requiredRecipients: [{ id: 'OPERATIONS_MANAGER', role: 'MANAGER' }],
      idempotencyKey: input.idempotencyKey,
      expiresAt: input.expiresAt,
    });
  }

  async escalateIncident(input: {
    incidentId: string;
    reason: string;
    findings: string[];
    evidenceRefs: string[];
    idempotencyKey: string;
  }) {
    const existing = await this.prisma.actionRequest.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existing) return { actionRequest: existing, idempotentReplay: true };

    return this.prisma.$transaction(
      async (transaction) => {
        const incident = await transaction.incident.findUnique({
          where: { id: input.incidentId },
        });
        if (!incident) {
          throw new DomainError(
            'INCIDENT_NOT_FOUND',
            'Incident was not found.',
          );
        }
        const result = {
          escalated: true,
          reason: input.reason,
          findings: input.findings,
          evidenceRefs: input.evidenceRefs,
        } satisfies Prisma.InputJsonObject;
        const actionRequest = await transaction.actionRequest.create({
          data: {
            incidentId: input.incidentId,
            type: ActionType.ESCALATE_INCIDENT,
            status: ActionStatus.EXECUTED,
            payload: result,
            requiredRecipients: [],
            confirmations: [],
            result,
            idempotencyKey: input.idempotencyKey,
            executedAt: new Date(),
          },
        });
        await transaction.incident.update({
          where: { id: input.incidentId },
          data: { status: IncidentStatus.ESCALATED, resolution: result },
        });
        return { actionRequest, idempotentReplay: false };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }
}
