import { Injectable } from '@nestjs/common';
import {
  ActionStatus,
  ConfirmationDecision,
  MessageKind,
  ParticipantRole,
  Prisma,
} from '@prisma/client';
import { DomainError } from '../common/domain-error';
import { PrismaService } from '../prisma/prisma.service';
import type {
  ConfirmationState,
  RecordedConfirmation,
  RequiredConfirmation,
} from './confirmation.types';

export interface MessageSearchFilters {
  scope?: Prisma.MessageWhereInput;
  participantId?: string;
  participantIds?: string[];
  driverOrderId?: string;
  incidentId?: string;
  text?: string;
  from?: Date;
  to?: Date;
  limit: number;
}

export interface SendMessageInput {
  incidentId?: string;
  driverOrderId?: string;
  actionRequestId?: string;
  senderId: string;
  senderRole: ParticipantRole;
  recipientId: string;
  recipientRole: ParticipantRole;
  content: string;
  kind?: MessageKind;
  confirmation?: ConfirmationDecision;
  idempotencyKey?: string;
}

@Injectable()
export class MessagingService {
  constructor(private readonly prisma: PrismaService) {}

  async searchMessages(filters: MessageSearchFilters) {
    const participantIds = [
      ...new Set([
        ...(filters.participantIds ?? []),
        ...(filters.participantId ? [filters.participantId] : []),
      ]),
    ];
    const limit = Math.min(100, Math.max(1, filters.limit));
    const messages = await this.prisma.message.findMany({
      where: {
        AND: filters.scope,
        ...(participantIds.length
          ? {
              OR: [
                { senderId: { in: participantIds } },
                { recipientId: { in: participantIds } },
              ],
            }
          : {}),
        ...(filters.driverOrderId
          ? { driverOrderId: filters.driverOrderId }
          : {}),
        ...(filters.incidentId ? { incidentId: filters.incidentId } : {}),
        ...(filters.text
          ? { content: { contains: filters.text, mode: 'insensitive' } }
          : {}),
        ...this.dateFilter(filters.from, filters.to),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      omit: { idempotencyKey: true },
    });
    return {
      messages: messages.slice(0, limit).map((message) => ({
        ...message,
        evidenceClassification: 'PARTICIPANT_STATEMENT' as const,
        verification: 'UNVERIFIED_UNLESS_CORROBORATED' as const,
      })),
      truncated: messages.length > limit,
    };
  }

  async sendMessage(
    input: SendMessageInput,
    checkActionScope = false,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const kind = input.kind ?? MessageKind.TEXT;
    if (kind === MessageKind.CONFIRMATION_RESPONSE) {
      return this.prisma.$transaction(
        (transaction) => this.recordConfirmation(input, transaction),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    }

    await Promise.all([
      this.assertParticipant(input.senderId, input.senderRole, client),
      this.assertParticipant(input.recipientId, input.recipientRole, client),
    ]);

    if (input.actionRequestId && input.incidentId) {
      const action = await client.actionRequest.findFirst({
        where: { id: input.actionRequestId, incidentId: input.incidentId },
        select: { id: true },
      });
      if (!action) {
        throw new DomainError(
          'TOOL_SCOPE_VIOLATION',
          'This operation is outside the current incident scope.',
        );
      }
    }

    if (checkActionScope && input.senderRole === ParticipantRole.AGENT) {
      await this.assertAgentRecipient(input, client);
    }

    if (input.idempotencyKey) {
      const existing = await client.message.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (existing) return { message: existing, idempotentReplay: true };
    }

    if (kind === MessageKind.CONFIRMATION_REQUEST && !input.actionRequestId) {
      throw new DomainError(
        'ACTION_REQUEST_REQUIRED',
        'Confirmation requests must reference a specific action request.',
      );
    }
    if (kind === MessageKind.CONFIRMATION_REQUEST) {
      await this.assertConfirmationRequest(input, client);
    }
    if (input.confirmation) {
      throw new DomainError(
        'INVALID_CONFIRMATION',
        'A confirmation decision is only valid on a confirmation response.',
      );
    }

    try {
      const message = await client.message.create({ data: input });
      return { message, idempotentReplay: false };
    } catch (error) {
      if (
        client === this.prisma &&
        input.idempotencyKey &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const message = await client.message.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
        });
        if (message) return { message, idempotentReplay: true };
      }
      throw error;
    }
  }

  async validateActionConfirmations(
    actionRequestId: string,
    now = new Date(),
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<ConfirmationState> {
    const action = await client.actionRequest.findUnique({
      where: { id: actionRequestId },
      include: {
        messages: {
          where: { kind: MessageKind.CONFIRMATION_RESPONSE },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!action) {
      throw new DomainError(
        'ACTION_NOT_FOUND',
        'Action request was not found.',
      );
    }
    const required = this.parseRequiredRecipients(action.requiredRecipients);
    const confirmations: RecordedConfirmation[] = action.messages
      .filter((message) => message.confirmation !== null)
      .map((message) => ({
        id: message.senderId,
        role: message.senderRole,
        decision: message.confirmation!,
        messageId: message.id,
        confirmedAt: message.createdAt.toISOString(),
      }));
    return this.evaluateConfirmations(
      required,
      confirmations,
      action.expiresAt,
      now,
    );
  }

  evaluateConfirmations(
    required: RequiredConfirmation[],
    confirmations: RecordedConfirmation[],
    expiresAt: Date | null,
    now: Date,
  ): ConfirmationState {
    if (expiresAt && expiresAt <= now) {
      return {
        valid: false,
        status: ActionStatus.EXPIRED,
        missing: required,
        rejectedBy: [],
        confirmations,
      };
    }
    const latest = new Map<string, RecordedConfirmation>();
    for (const confirmation of confirmations) {
      latest.set(this.participantKey(confirmation), confirmation);
    }
    const rejectedBy = required.filter(
      (participant) =>
        latest.get(this.participantKey(participant))?.decision ===
        ConfirmationDecision.REJECT,
    );
    const missing = required.filter(
      (participant) => !latest.has(this.participantKey(participant)),
    );
    const valid = rejectedBy.length === 0 && missing.length === 0;
    return {
      valid,
      status:
        rejectedBy.length > 0
          ? ActionStatus.REJECTED
          : valid
            ? ActionStatus.APPROVED
            : ActionStatus.PENDING_CONFIRMATION,
      missing,
      rejectedBy,
      confirmations: [...latest.values()],
    };
  }

  async recordConfirmation(
    input: SendMessageInput,
    transaction: Prisma.TransactionClient,
  ) {
    if (
      input.senderRole === ParticipantRole.AGENT ||
      input.senderRole === ParticipantRole.SYSTEM
    ) {
      throw new DomainError(
        'CONFIRMATION_NOT_AUTHORIZED',
        'Only eligible participants can confirm an action.',
      );
    }
    const confirmation = input.confirmation;
    if (
      !input.actionRequestId ||
      (confirmation !== ConfirmationDecision.APPROVE &&
        confirmation !== ConfirmationDecision.REJECT)
    ) {
      throw new DomainError(
        'INVALID_CONFIRMATION',
        'Confirmation responses require an action request and explicit decision.',
      );
    }
    await Promise.all([
      this.assertParticipant(input.senderId, input.senderRole, transaction),
      this.assertParticipant(
        input.recipientId,
        input.recipientRole,
        transaction,
      ),
    ]);
    const action = await transaction.actionRequest.findUnique({
      where: { id: input.actionRequestId },
      include: {
        incident: { select: { driverOrderId: true } },
        messages: {
          where: { kind: MessageKind.CONFIRMATION_RESPONSE },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!action) {
      throw new DomainError(
        'ACTION_NOT_FOUND',
        'Action request was not found.',
      );
    }
    if (input.incidentId && input.incidentId !== action.incidentId) {
      throw new DomainError(
        'INCIDENT_MISMATCH',
        'Confirmation must belong to the action request incident.',
      );
    }
    if (
      input.driverOrderId &&
      input.driverOrderId !== action.incident.driverOrderId
    ) {
      throw new DomainError(
        'TRIP_MISMATCH',
        'The confirmation trip must match the action request incident.',
      );
    }
    const required = this.parseRequiredRecipients(action.requiredRecipients);
    const sender = { id: input.senderId, role: input.senderRole };
    if (
      !required.some(
        (participant) =>
          this.participantKey(participant) === this.participantKey(sender),
      )
    ) {
      throw new DomainError(
        'CONFIRMATION_NOT_AUTHORIZED',
        'The sender is not a required confirmer for this action.',
      );
    }
    const replay = action.messages.find(
      (message) =>
        message.senderId === sender.id &&
        message.senderRole === sender.role &&
        message.confirmation === confirmation,
    );
    if (replay) return { message: replay, idempotentReplay: true } as const;

    const now = new Date();
    if (action.expiresAt && action.expiresAt <= now) {
      throw new DomainError('ACTION_EXPIRED', 'Action request expired.');
    }
    if (action.status !== ActionStatus.PENDING_CONFIRMATION) {
      throw new DomainError(
        'ACTION_NOT_CONFIRMABLE',
        `Action request is already ${action.status}.`,
      );
    }
    const message = await transaction.message.create({
      data: {
        ...input,
        incidentId: action.incidentId,
        kind: MessageKind.CONFIRMATION_RESPONSE,
        createdAt: now,
      },
    });
    const confirmations: RecordedConfirmation[] = [
      ...action.messages
        .filter((item) => item.confirmation !== null)
        .map((item) => ({
          id: item.senderId,
          role: item.senderRole,
          decision: item.confirmation!,
          messageId: item.id,
          confirmedAt: item.createdAt.toISOString(),
        })),
      {
        ...sender,
        decision: confirmation,
        messageId: message.id,
        confirmedAt: message.createdAt.toISOString(),
      },
    ];
    const state = this.evaluateConfirmations(
      required,
      confirmations,
      action.expiresAt,
      now,
    );
    await transaction.actionRequest.update({
      where: { id: action.id },
      data: {
        status: state.status,
        confirmations: state.confirmations as unknown as Prisma.InputJsonValue,
      },
    });
    return {
      message,
      confirmationState: state,
      idempotentReplay: false,
    } as const;
  }

  private async assertConfirmationRequest(
    input: SendMessageInput,
    client: Prisma.TransactionClient,
  ): Promise<void> {
    const action = await client.actionRequest.findUnique({
      where: { id: input.actionRequestId! },
    });
    if (!action) {
      throw new DomainError(
        'ACTION_NOT_FOUND',
        'Action request was not found.',
      );
    }
    if (action.status !== ActionStatus.PENDING_CONFIRMATION) {
      throw new DomainError(
        'ACTION_NOT_CONFIRMABLE',
        `Action request is already ${action.status}.`,
      );
    }
    if (action.expiresAt && action.expiresAt <= new Date()) {
      throw new DomainError('ACTION_EXPIRED', 'Action request expired.');
    }
    if (input.incidentId && input.incidentId !== action.incidentId) {
      throw new DomainError(
        'INCIDENT_MISMATCH',
        'Confirmation request must belong to the action request incident.',
      );
    }
    const required = this.parseRequiredRecipients(action.requiredRecipients);
    if (
      !required.some(
        (participant) =>
          participant.id === input.recipientId &&
          participant.role === input.recipientRole,
      )
    ) {
      throw new DomainError(
        'RECIPIENT_NOT_REQUIRED',
        'The message recipient is not a required confirmer for this action.',
      );
    }
  }

  private async assertAgentRecipient(
    input: SendMessageInput,
    client: Prisma.TransactionClient,
  ) {
    const denied = () =>
      new DomainError(
        'TOOL_SCOPE_VIOLATION',
        'The recipient or trip is outside the current incident scope.',
      );
    if (
      !input.incidentId ||
      input.recipientRole === 'AGENT' ||
      input.recipientRole === 'SYSTEM'
    )
      throw denied();
    const incident = await client.incident.findUnique({
      where: { id: input.incidentId },
      select: { reporterId: true, reporterRole: true, driverOrderId: true },
    });
    if (
      !incident ||
      (input.driverOrderId &&
        incident.driverOrderId &&
        input.driverOrderId !== incident.driverOrderId)
    )
      throw denied();
    const reporter =
      incident.reporterId === input.recipientId &&
      incident.reporterRole === input.recipientRole;
    const tripScope: Prisma.DriverOrderWhereInput = incident.driverOrderId
      ? { id: incident.driverOrderId }
      : {
          id: input.driverOrderId,
          OR: [
            ...(incident.reporterRole === 'DRIVER'
              ? [{ driverId: incident.reporterId }]
              : []),
            ...(incident.reporterRole === 'WORKER'
              ? [{ items: { some: { workerId: incident.reporterId } } }]
              : []),
            ...(incident.reporterRole === 'CUSTOMER'
              ? [
                  {
                    items: {
                      some: { order: { customerId: incident.reporterId } },
                    },
                  },
                ]
              : []),
          ],
        };
    if (reporter && !input.driverOrderId) return;
    if (
      input.kind === 'CONFIRMATION_REQUEST' &&
      input.actionRequestId &&
      !input.driverOrderId
    ) {
      return; // The action association and required recipient are checked in sendMessage.
    }
    const recipient =
      input.recipientRole === 'DRIVER'
        ? { driverId: input.recipientId }
        : input.recipientRole === 'WORKER'
          ? { items: { some: { workerId: input.recipientId } } }
          : input.recipientRole === 'CUSTOMER'
            ? { items: { some: { order: { customerId: input.recipientId } } } }
            : undefined;
    if (
      input.kind === 'CONFIRMATION_REQUEST' &&
      input.actionRequestId &&
      incident.driverOrderId &&
      input.driverOrderId === incident.driverOrderId
    ) {
      return;
    }
    if (!reporter && !recipient) throw denied();
    const trip = await client.driverOrder.findFirst({
      where: { AND: reporter ? [tripScope] : [tripScope, recipient!] },
      select: { id: true },
    });
    if (!trip) throw denied();
  }

  async assertIncidentMessageSender(
    incidentId: string,
    input: SendMessageInput,
  ) {
    if (input.senderRole === 'AGENT' || input.senderRole === 'SYSTEM') {
      throw new DomainError(
        'MESSAGE_NOT_AUTHORIZED',
        'An inbound message must come from a participant.',
      );
    }
    await this.assertParticipant(input.senderId, input.senderRole);
    const sender = {
      ...input,
      incidentId,
      recipientId: input.senderId,
      recipientRole: input.senderRole,
      kind: MessageKind.TEXT,
    };
    try {
      await this.assertAgentRecipient(sender, this.prisma);
    } catch (error) {
      if (
        !(error instanceof DomainError) ||
        error.code !== 'TOOL_SCOPE_VIOLATION'
      )
        throw error;
      const contacted = await this.prisma.message.findFirst({
        where: {
          incidentId,
          senderRole: ParticipantRole.AGENT,
          recipientId: input.senderId,
          recipientRole: input.senderRole,
          driverOrderId: input.driverOrderId,
        },
        select: { id: true },
      });
      if (contacted) return;
      if (!input.driverOrderId) {
        const required = await this.prisma.actionRequest.findFirst({
          where: {
            incidentId,
            status: { in: ['PENDING_CONFIRMATION', 'APPROVED'] },
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
            requiredRecipients: {
              array_contains: [{ id: input.senderId, role: input.senderRole }],
            },
          },
          select: { id: true },
        });
        if (required) return;
      }
      throw error;
    }
  }

  private parseRequiredRecipients(
    value: Prisma.JsonValue,
  ): RequiredConfirmation[] {
    if (!Array.isArray(value)) {
      throw new DomainError(
        'INVALID_ACTION_DATA',
        'Action request recipients are invalid.',
      );
    }
    const recipients = value.filter(
      (item): item is { id: string; role: ParticipantRole } =>
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        typeof item.id === 'string' &&
        typeof item.role === 'string' &&
        Object.values(ParticipantRole).includes(item.role as ParticipantRole),
    );
    if (recipients.length !== value.length) {
      throw new DomainError(
        'INVALID_ACTION_DATA',
        'Action request recipients are invalid.',
      );
    }
    return recipients;
  }

  private async assertParticipant(
    id: string,
    role: ParticipantRole,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    let exists = true;
    if (role === ParticipantRole.DRIVER) {
      exists = Boolean(await client.driver.findUnique({ where: { id } }));
    } else if (role === ParticipantRole.WORKER) {
      exists = Boolean(await client.worker.findUnique({ where: { id } }));
    } else if (role === ParticipantRole.CUSTOMER) {
      exists = Boolean(
        (await client.order.findFirst({ where: { customerId: id } })) ??
        (await client.incident.findFirst({
          where: { reporterId: id, reporterRole: ParticipantRole.CUSTOMER },
        })),
      );
    }
    if (!exists) {
      throw new DomainError(
        'PARTICIPANT_NOT_FOUND',
        `${role} participant ${id} was not found.`,
      );
    }
  }

  private participantKey(participant: RequiredConfirmation): string {
    return `${participant.role}:${participant.id}`;
  }

  private dateFilter(from?: Date, to?: Date) {
    return from || to
      ? {
          createdAt: {
            ...(from ? { gte: from } : {}),
            ...(to ? { lte: to } : {}),
          },
        }
      : {};
  }
}
