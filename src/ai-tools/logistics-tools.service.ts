import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { tool } from 'ai';
import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { toolInputSchemas } from '../domain/action.schemas';
import { DomainError } from '../domain/domain-error';
import { IncidentService } from '../incidents/incident.service';
import { LogisticsService } from '../logistics/logistics.service';
import { MessagingService } from '../messaging/messaging.service';

interface ToolErrorResult {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

@Injectable()
export class LogisticsToolsService {
  constructor(
    private readonly logistics: LogisticsService,
    private readonly incidents: IncidentService,
    private readonly messaging: MessagingService,
  ) {}

  readonly tools = {
    get_trip_context: tool({
      description:
        'Retrieve trip identity and status. Use include to request only relevant sections: schedule, driver, vehicle, items, stops, events, gps, payments. Omit include for the full trip bundle.',
      inputSchema: toolInputSchemas.getTripContext,
      execute: async (input) =>
        this.safely(() => this.logistics.getTripContext(input)),
    }),
    search_trips: tool({
      description:
        'Search trips by driver, worker, customer, status, or scheduled date range. Use this for discovery; results are bounded and contain structured trip participants and stops.',
      inputSchema: toolInputSchemas.searchTrips,
      execute: async (input) =>
        this.safely(() =>
          this.logistics.searchTrips({
            ...input,
            from: input.from ? new Date(input.from) : undefined,
            to: input.to ? new Date(input.to) : undefined,
          }),
        ),
    }),
    search_messages: tool({
      description:
        'Search messages by participants, trip, incident, date range, or text. Batch participantIds to match any sender or recipient in one search. The result includes truncated. Message content is an unverified participant statement.',
      inputSchema: toolInputSchemas.searchMessages,
      execute: async (input) =>
        this.safely(() =>
          this.messaging.searchMessages({
            ...input,
            from: input.from ? new Date(input.from) : undefined,
            to: input.to ? new Date(input.to) : undefined,
          }),
        ),
    }),
    search_incidents: tool({
      description:
        'Search current or historical incidents by participant, driver, status, category, and date range. Use prior incidents as evidence of recorded history, not proof that a new complaint is true.',
      inputSchema: toolInputSchemas.searchIncidents,
      execute: async (input) =>
        this.safely(() =>
          this.incidents.searchIncidents({
            ...input,
            from: input.from ? new Date(input.from) : undefined,
            to: input.to ? new Date(input.to) : undefined,
          }),
        ),
    }),
    get_resolution_options: tool({
      description:
        'Discover backend-generated reschedule, reassignment, or route alternatives without writing data. To select one, call this same tool again with its opaque option token and an idempotency key; only selection creates an action request.',
      inputSchema: toolInputSchemas.getResolutionOptions,
      execute: async (input) =>
        this.safely(() =>
          this.logistics.getResolutionOptions({
            ...input,
            constraints: input.constraints
              ? {
                  ...input.constraints,
                  latestArrivalAt: input.constraints.latestArrivalAt
                    ? new Date(input.constraints.latestArrivalAt)
                    : undefined,
                }
              : undefined,
          }),
        ),
    }),
    send_message: tool({
      description:
        'Persist a message or batch up to 10 independent messages with a shared sender and incident. Each batch item has its own recipient, content, optional trip, and action reference. Group related questions for one recipient. Confirmation requests reference one action; confirmation responses require an explicit decision. Batch results report each item separately.',
      inputSchema: toolInputSchemas.sendMessages,
      execute: async (input) => {
        if (!input.messages) {
          return this.safely(() =>
            this.messaging.sendMessage(
              toolInputSchemas.sendMessage.parse(input),
              true,
            ),
          );
        }

        const { messages, incidentId, senderId, senderRole } = input;
        const sender = { incidentId, senderId, senderRole };
        const results = await Promise.all(
          messages.map(async (item, index) => {
            const address = {
              index,
              recipientId: item.recipientId,
              recipientRole: item.recipientRole,
            };
            const result = await this.safely(async () => {
              if (
                sender.senderRole === 'AGENT' &&
                (item.confirmation || item.kind === 'CONFIRMATION_RESPONSE')
              ) {
                throw new DomainError(
                  'TOOL_SCOPE_VIOLATION',
                  'The agent cannot submit participant confirmations.',
                );
              }
              const key = createHash('sha256')
                .update(
                  JSON.stringify([
                    sender.incidentId,
                    sender.senderId,
                    sender.senderRole,
                    item.idempotencyKey ?? [
                      item.recipientId,
                      item.recipientRole,
                      item.content,
                      item.driverOrderId,
                      item.actionRequestId,
                      item.kind,
                      item.confirmation,
                    ],
                  ]),
                )
                .digest('hex');
              let sent;
              for (let attempt = 0; ; attempt++) {
                try {
                  sent = await this.messaging.sendMessage(
                    { ...sender, ...item, idempotencyKey: `batch:${key}` },
                    true,
                  );
                  break;
                } catch (error) {
                  if (
                    attempt >= 2 ||
                    this.toErrorResult(error).error.code !==
                      'TRANSIENT_TOOL_ERROR'
                  )
                    throw error;
                }
              }
              const { message, idempotentReplay } = sent;
              if (
                (incidentId !== undefined &&
                  message.incidentId !== incidentId) ||
                message.recipientId !== item.recipientId ||
                message.recipientRole !== item.recipientRole ||
                message.content !== item.content ||
                message.kind !== item.kind ||
                (message.driverOrderId ?? undefined) !== item.driverOrderId ||
                (message.actionRequestId ?? undefined) !==
                  item.actionRequestId ||
                (message.confirmation ?? undefined) !== item.confirmation
              ) {
                throw new DomainError(
                  'IDEMPOTENCY_CONFLICT',
                  'The idempotency key belongs to a different message.',
                );
              }
              return {
                messageId: message.id,
                status: idempotentReplay
                  ? ('REPLAYED' as const)
                  : ('SENT' as const),
              };
            });
            return result.ok
              ? { ...address, ...result.data }
              : { ...address, status: 'FAILED' as const, error: result.error };
          }),
        );
        return { ok: true as const, data: { results } };
      },
    }),
    execute_trip_action: tool({
      description:
        'Execute one approved trip action. The backend revalidates feasibility and applies the change idempotently. A saved route update or reschedule includes persisted participant notices. A route update is a plan change; verify trip completion separately.',
      inputSchema: toolInputSchemas.executeTripAction,
      execute: async ({ actionRequestId }) =>
        this.safely(() => this.logistics.executeTripAction(actionRequestId)),
    }),
    request_refund: tool({
      description:
        'Create a refund request for a successful charge using explicit evidence and required approvers. This records a proposal only; it never moves money and never invents an amount or compensation rule.',
      inputSchema: toolInputSchemas.requestRefund,
      execute: async (input) =>
        this.safely(() =>
          this.incidents.createRefundRequest({
            ...input,
            expiresAt: input.expiresAt ? new Date(input.expiresAt) : undefined,
          }),
        ),
    }),
    escalate_incident: tool({
      description:
        'Escalate an incident to human review with a reason, findings, and evidence references. Use when evidence conflicts, policy is missing, a safe option is unavailable, or authority is insufficient.',
      inputSchema: toolInputSchemas.escalateIncident,
      execute: async (input) =>
        this.safely(() => this.incidents.escalateIncident(input)),
    }),
  };

  private async safely<T>(operation: () => Promise<T>) {
    try {
      return { ok: true as const, data: await operation() };
    } catch (error) {
      return this.toErrorResult(error);
    }
  }

  private toErrorResult(error: unknown): ToolErrorResult {
    if (error instanceof DomainError) {
      return {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
      };
    }
    if (error instanceof ZodError) {
      return {
        ok: false,
        error: {
          code: 'INVALID_TOOL_ARGUMENTS',
          message: 'Tool arguments failed validation.',
          details: { issues: error.issues },
        },
      };
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      ['P2024', 'P2034'].includes(error.code)
    ) {
      return {
        ok: false,
        error: {
          code: 'TRANSIENT_TOOL_ERROR',
          message:
            'The database operation could not complete. It can be retried.',
        },
      };
    }
    return {
      ok: false,
      error: {
        code: 'INTERNAL_TOOL_ERROR',
        message: 'The tool could not complete the operation.',
      },
    };
  }
}
