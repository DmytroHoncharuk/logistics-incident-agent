import { Injectable } from '@nestjs/common';
import {
  ActionStatus,
  ActionType,
  type IncidentCategory,
  IncidentStatus,
  Prisma,
} from '@prisma/client';
import { DomainError } from '../common/domain-error';
import type { RequiredConfirmation } from '../messaging/confirmation.types';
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

const REFUND_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

interface IncidentSearchFilters {
  scope?: Prisma.IncidentWhereInput;
  participantId?: string;
  driverId?: string;
  statuses?: IncidentStatus[];
  categories?: IncidentCategory[];
  from?: Date;
  to?: Date;
  limit: number;
}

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
        driverOrder: { select: { driverId: true } },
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
        AND: [
          ...(filters.scope ? [filters.scope] : []),
          ...(filters.categories?.length
            ? [
                {
                  OR: [
                    { categories: { hasSome: filters.categories } },
                    { categories: { isEmpty: true } },
                  ],
                },
              ]
            : []),
        ],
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
    options?: {
      client: Prisma.TransactionClient;
      categories?: IncidentCategory[];
    },
  ) {
    const transition = async (transaction: Prisma.TransactionClient) => {
      const incident = await transaction.incident.findUnique({
        where: { id: incidentId },
      });
      if (!incident) {
        throw new DomainError('INCIDENT_NOT_FOUND', 'Incident was not found.');
      }
      const changed = incident.status !== nextStatus;
      if (
        !changed &&
        resolution === undefined &&
        options?.categories === undefined
      )
        return incident;
      if (
        changed &&
        !ALLOWED_TRANSITIONS[incident.status].includes(nextStatus)
      ) {
        throw new DomainError(
          'INVALID_INCIDENT_TRANSITION',
          `Cannot transition incident from ${incident.status} to ${nextStatus}.`,
        );
      }
      if (changed && nextStatus === IncidentStatus.RESOLVED) {
        const pending = await transaction.actionRequest.count({
          where: {
            incidentId,
            status: { in: ['PENDING_CONFIRMATION', 'APPROVED'] },
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
        });
        if (pending)
          throw new DomainError(
            'INCIDENT_ACTIONS_PENDING',
            'Required incident actions are still outstanding.',
          );
      }
      return transaction.incident.update({
        where: { id: incidentId },
        data: {
          status: nextStatus,
          ...(resolution === undefined ? {} : { resolution }),
          categories: options?.categories,
          resolvedAt: changed
            ? nextStatus === IncidentStatus.RESOLVED
              ? new Date()
              : null
            : incident.resolvedAt,
        },
      });
    };
    return options
      ? transition(options.client)
      : this.prisma.$transaction(transition, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
  }

  async createActionRequest(
    input: CreateActionRequestInput,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const existing = await client.actionRequest.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existing) {
      this.assertActionReplay(existing, input.incidentId, input.type);
      return { actionRequest: existing, idempotentReplay: true };
    }

    const incident = await client.incident.findUnique({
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
      const actionRequest = await client.actionRequest.create({
        data: {
          incidentId: input.incidentId,
          type: input.type,
          status: input.immediatelyExecuted
            ? ActionStatus.EXECUTED
            : ActionStatus.PENDING_CONFIRMATION,
          payload: input.payload,
          requiredRecipients: input.requiredRecipients,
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
        client === this.prisma &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const replay = await this.prisma.actionRequest.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
        });
        if (replay) {
          this.assertActionReplay(replay, input.incidentId, input.type);
          return { actionRequest: replay, idempotentReplay: true };
        }
      }
      throw error;
    }
  }

  async createRefundRequest(input: RefundRequestInput) {
    const existing = await this.prisma.actionRequest.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existing) {
      this.assertActionReplay(
        existing,
        input.incidentId,
        ActionType.REQUEST_REFUND,
      );
      return { actionRequest: existing, idempotentReplay: true };
    }
    if (!input.paymentId && !input.orderId) {
      throw new DomainError(
        'PAYMENT_REFERENCE_REQUIRED',
        'Supply a payment or order reference.',
      );
    }
    if (!input.evidenceRefs.some((ref) => ref.trim())) {
      throw new DomainError(
        'EVIDENCE_REQUIRED',
        'A refund request requires evidence references.',
      );
    }

    return this.prisma.$transaction(
      async (tx) => {
        const incident = await tx.incident.findUnique({
          where: { id: input.incidentId },
        });
        if (!incident)
          throw new DomainError(
            'INCIDENT_NOT_FOUND',
            'Incident was not found.',
          );
        const order: Prisma.OrderWhereInput = {
          ...(incident.reporterRole === 'CUSTOMER' && {
            customerId: incident.reporterId,
          }),
          ...((incident.driverOrderId ||
            incident.reporterRole === 'WORKER') && {
            items: {
              some: {
                ...(incident.driverOrderId && {
                  driverOrderId: incident.driverOrderId,
                }),
                ...(incident.reporterRole === 'WORKER' && {
                  workerId: incident.reporterId,
                }),
              },
            },
          }),
        };
        if (
          !incident.driverOrderId &&
          !['CUSTOMER', 'WORKER'].includes(incident.reporterRole)
        ) {
          throw new DomainError(
            'PAYMENT_SCOPE_VIOLATION',
            'The incident has no verified connection to a payment.',
          );
        }
        const payments = await tx.payment.findMany({
          where: {
            id: input.paymentId,
            orderId: input.orderId,
            order,
            type: { not: 'REFUND' },
            status: 'SUCCEEDED',
          },
          include: { refunds: true },
          take: 2,
        });
        const [payment] = payments;
        if (!payment)
          throw new DomainError(
            'PAYMENT_NOT_FOUND',
            'No eligible payment was found for this incident.',
          );
        if (payments.length > 1)
          throw new DomainError(
            'AMBIGUOUS_PAYMENT',
            'Specify the exact payment ID.',
          );
        const validAmount = (amount: number) =>
          Number.isSafeInteger(amount) && amount > 0;
        const refunds = payment.refunds.filter((refund) =>
          ['SUCCEEDED', 'PENDING'].includes(refund.status),
        );
        if (
          !validAmount(payment.amount) ||
          !REFUND_CURRENCIES.has(payment.currency) ||
          refunds.some(
            (refund) =>
              refund.type !== 'REFUND' ||
              refund.orderId !== payment.orderId ||
              refund.currency !== payment.currency ||
              !validAmount(refund.amount),
          )
        ) {
          throw new DomainError(
            'INVALID_PAYMENT_DATA',
            'The payment or refund ledger has invalid amounts, currency, or linkage.',
          );
        }
        const unallocated = await tx.payment.count({
          where: {
            orderId: payment.orderId,
            type: 'REFUND',
            originalPaymentId: null,
            status: { in: ['SUCCEEDED', 'PENDING'] },
          },
        });
        if (unallocated)
          throw new DomainError(
            'INVALID_PAYMENT_DATA',
            'An existing refund is not linked to its charge.',
          );
        const amount =
          payment.amount -
          refunds.reduce((sum, refund) => sum + refund.amount, 0);
        if (!validAmount(amount))
          throw new DomainError(
            'ALREADY_REFUNDED',
            'There is no refundable balance.',
          );
        const duplicate = await tx.actionRequest.findFirst({
          where: {
            type: 'REQUEST_REFUND',
            payload: { path: ['paymentId'], equals: payment.id },
            OR: [
              { status: 'EXECUTED' },
              {
                status: { in: ['PENDING_CONFIRMATION', 'APPROVED'] },
                OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
              },
            ],
          },
          select: { id: true, idempotencyKey: true },
        });
        if (duplicate && duplicate.idempotencyKey !== input.idempotencyKey) {
          throw new DomainError(
            'REFUND_ALREADY_REQUESTED',
            'A refund request already exists for this payment.',
          );
        }
        return this.createActionRequest(
          {
            incidentId: input.incidentId,
            type: ActionType.REQUEST_REFUND,
            payload: {
              paymentId: payment.id,
              orderId: payment.orderId,
              amount,
              currency: payment.currency,
              reason: input.reason,
              evidenceRefs: input.evidenceRefs,
              operation: 'REQUEST_ONLY',
            },
            requiredRecipients: [{ id: 'OPERATIONS_MANAGER', role: 'MANAGER' }],
            idempotencyKey: input.idempotencyKey,
            expiresAt: input.expiresAt,
          },
          tx,
        );
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  private assertActionReplay(
    action: { incidentId: string; type: ActionType },
    incidentId: string,
    type: ActionType,
  ) {
    if (action.incidentId !== incidentId || action.type !== type) {
      throw new DomainError(
        'ACTION_SCOPE_MISMATCH',
        'The action key belongs to a different incident or action type.',
      );
    }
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
    if (existing) {
      this.assertActionReplay(
        existing,
        input.incidentId,
        ActionType.ESCALATE_INCIDENT,
      );
      return { actionRequest: existing, idempotentReplay: true };
    }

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
        if (incident.status === 'ESCALATED') {
          throw new DomainError(
            'INCIDENT_CLOSED',
            'The incident is already escalated.',
          );
        }
        const result = {
          escalated: true,
          reason: input.reason,
          findings: input.findings,
          evidenceRefs: input.evidenceRefs,
        } satisfies Prisma.InputJsonObject;
        await this.transitionState(input.incidentId, 'ESCALATED', result, {
          client: transaction,
        });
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
        return { actionRequest, idempotentReplay: false };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }
}
