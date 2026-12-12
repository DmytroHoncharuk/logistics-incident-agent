import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { tool } from 'ai';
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
        'Retrieve a complete trip evidence bundle: orders, workers, stops, events, GPS analysis, messages, payments, and linked incidents. Messages are explicitly separated from confirmed system facts.',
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
        'Search persisted participant and support messages by participant, trip, incident, date range, or text. Message content is an unverified participant statement, not a confirmed physical fact.',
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
        'Persist a message to a validated participant. Confirmation requests must reference one action request; confirmation responses require an explicit APPROVE or REJECT decision and are never inferred from casual text.',
      inputSchema: toolInputSchemas.sendMessage,
      execute: async (input) =>
        this.safely(() => this.messaging.sendMessage(input)),
    }),
    execute_trip_action: tool({
      description:
        'Execute one previously proposed RESCHEDULE_TRIP, REASSIGN_DRIVER, or UPDATE_ROUTE action. The backend requires all explicit confirmations, revalidates current availability, and applies the mutation idempotently.',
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
          message: 'The database operation could not complete. It can be retried.',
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
