import { Injectable } from '@nestjs/common';
import {
  ActionStatus,
  ConfirmationDecision,
  MessageKind,
  ParticipantRole,
  Prisma,
} from '@prisma/client';
import { DomainError } from '../domain/domain-error';
import {
  ConfirmationState,
  RecordedConfirmation,
  RequiredConfirmation,
} from '../domain/domain.types';
import { PrismaService } from '../prisma/prisma.service';

export interface MessageSearchFilters {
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

  async sendMessage(input: SendMessageInput, checkActionScope = false) {
    const kind = input.kind ?? MessageKind.TEXT;
    if (kind === MessageKind.CONFIRMATION_RESPONSE) {
      return this.prisma.$transaction(
        (transaction) => this.recordConfirmation(input, transaction),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    }

    await Promise.all([
      this.assertParticipant(input.senderId, input.senderRole),
      this.assertParticipant(input.recipientId, input.recipientRole),
    ]);

    if (checkActionScope && input.actionRequestId && input.incidentId) {
      const action = await this.prisma.actionRequest.findFirst({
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

    if (input.idempotencyKey) {
      const existing = await this.prisma.message.findUnique({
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
      await this.assertConfirmationRequest(input);
    }
    if (input.confirmation) {
      throw new DomainError(
        'INVALID_CONFIRMATION',
        'A confirmation decision is only valid on a confirmation response.',
      );
    }

    try {
      const message = await this.prisma.message.create({ data: input });
      return { message, idempotentReplay: false };
    } catch (error) {
      if (
        input.idempotencyKey &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const message = await this.prisma.message.findUnique({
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
  ): Promise<ConfirmationState> {
    const action = await this.prisma.actionRequest.findUnique({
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
  ): Promise<void> {
    const action = await this.prisma.actionRequest.findUnique({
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
        (await client.incident.findFirst({ where: { reporterId: id } })),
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
