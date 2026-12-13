import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText, Output, stepCountIs, type Tool } from 'ai';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { IncidentToolsService } from '../ai-tools/incident-tools.service';
import { MessagingToolsService } from '../ai-tools/messaging-tools.service';
import { TripToolsService } from '../ai-tools/trip-tools.service';
import type { IncidentService } from '../incidents/incident.service';
import { tripActionEnvelopeSchema } from '../logistics/trip.schemas';
import { PrismaService } from '../prisma/prisma.service';
import { AGENT_ID, agentResultSchema, systemPrompt } from './agent.prompt';

type IncidentContext = Awaited<ReturnType<IncidentService['getAgentContext']>>;
type ToolResult =
  { ok: true } | { ok: false; error: { code: string; message: string } };
type ToolName =
  | keyof TripToolsService['tools']
  | keyof IncidentToolsService['tools']
  | keyof MessagingToolsService['tools'];

const MAX_STEPS = 15;
const MAX_TOOL_CALLS = 25;
const RUN_TIMEOUT_MS = 120_000;

function logJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(
    JSON.stringify(value, (key, item: unknown) =>
      /^(content|description|firstName|lastName|address|plateNumber|selectedOptionToken|optionToken|idempotencyKey|context|resolution|metadata)$/i.test(
        key,
      )
        ? '[redacted]'
        : item,
    ),
  ) as Prisma.InputJsonValue;
}

@Injectable()
export class AgentService {
  constructor(
    private readonly config: ConfigService,
    private readonly tripTools: TripToolsService,
    private readonly incidentTools: IncidentToolsService,
    private readonly messagingTools: MessagingToolsService,
    private readonly prisma: PrismaService,
  ) {}

  get model() {
    return this.config.get<string>('OPENAI_MODEL') || 'gpt-5-mini';
  }

  async execute(runId: string, incident: IncidentContext, model: string) {
    const provider = createOpenAI({
      apiKey: this.config.get<string>('OPENAI_API_KEY'),
    });
    const signal = AbortSignal.timeout(RUN_TIMEOUT_MS);
    let calls = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let auditFailed = false;
    let selectedOption: { token: unknown; key: unknown } | undefined;
    let obsoleteAction = false;
    const wrap = <I extends object, O extends ToolResult>(
      name: ToolName,
      original: Tool<I, O>,
    ): Tool<I, ToolResult> => ({
      description: original.description,
      inputSchema: original.inputSchema,
      strict: false,
      execute: async (input, options) => {
        if (++calls > MAX_TOOL_CALLS || signal.aborted) {
          return {
            ok: false,
            error: {
              code: 'EXECUTION_LIMIT',
              message: 'The execution budget has been exhausted.',
            },
          };
        }

        const startedAt = Date.now();
        try {
          await this.prisma.toolExecution.create({
            data: {
              agentRunId: runId,
              toolCallId: options.toolCallId,
              toolName: name,
              input: logJson(input),
            },
          });
          const scopedInput = await this.scopeToolInput(name, input, incident);
          let result: O | ToolResult = {
            ok: false,
            error: {
              code: 'TOOL_SCOPE_VIOLATION',
              message: 'This operation is outside the current incident scope.',
            },
          };
          if (scopedInput) {
            const option =
              name === 'get_resolution_options' &&
              'selectedOptionToken' in scopedInput &&
              scopedInput.selectedOptionToken;
            const key =
              'idempotencyKey' in scopedInput && scopedInput.idempotencyKey;
            if (
              option &&
              (obsoleteAction ||
                (selectedOption &&
                  (selectedOption.token !== option ||
                    selectedOption.key !== key)))
            ) {
              result = {
                ok: false,
                error: {
                  code: 'REPROPOSAL_LIMIT',
                  message:
                    'A different proposal requires a later agent run and fresh confirmations.',
                },
              };
            } else {
              for (let attempt = 0; attempt < 3; attempt++) {
                signal.throwIfAborted();
                result = (await original.execute!(scopedInput, options)) as O;
                if (result.ok || result.error.code !== 'TRANSIENT_TOOL_ERROR')
                  break;
              }
              if (option && result.ok) selectedOption = { token: option, key };
              if (
                name === 'execute_trip_action' &&
                !result.ok &&
                [
                  'ACTION_EXPIRED',
                  'ACTION_NO_LONGER_FEASIBLE',
                  'INCIDENT_NOT_ACTIVE',
                  'APPROVERS_CHANGED',
                ].includes(result.error.code)
              )
                obsoleteAction = true;
            }
          }

          await this.prisma.toolExecution.update({
            where: {
              agentRunId_toolCallId: {
                agentRunId: runId,
                toolCallId: options.toolCallId,
              },
            },
            data: {
              status: result.ok ? 'SUCCEEDED' : 'FAILED',
              output: logJson(result),
              error: result.ok ? null : result.error.code,
              durationMs: Date.now() - startedAt,
            },
          });
          return result;
        } catch {
          auditFailed = true;
          return {
            ok: false,
            error: {
              code: 'TOOL_EXECUTION_FAILED',
              message: 'Tool execution could not be verified.',
            },
          };
        }
      },
    });

    const tools = {
      ...this.tripTools.tools,
      ...this.incidentTools.tools,
      ...this.messagingTools.tools,
    };
    const result = await generateText({
      model: provider.responses(model),
      system: systemPrompt,
      prompt: JSON.stringify({
        id: incident.id,
        createdAt: incident.createdAt,
        reporterId: incident.reporterId,
        reporterRole: incident.reporterRole,
        description: incident.description,
        driverOrderId: incident.driverOrderId,
        categories: incident.categories,
        context: incident.context,
        messages: incident.messages,
        actionRequests: incident.actionRequests.map(
          ({ payload, ...request }) => {
            const envelope = tripActionEnvelopeSchema.safeParse(payload);
            return {
              ...request,
              payload: envelope.success
                ? {
                    action: envelope.data.action,
                    constraints: envelope.data.constraints,
                  }
                : payload,
            };
          },
        ),
        previousResult: incident.runs[0]?.result,
      }),
      tools: {
        get_trip_context: wrap('get_trip_context', tools.get_trip_context),
        search_trips: wrap('search_trips', tools.search_trips),
        search_messages: wrap('search_messages', tools.search_messages),
        search_incidents: wrap('search_incidents', tools.search_incidents),
        get_resolution_options: wrap(
          'get_resolution_options',
          tools.get_resolution_options,
        ),
        send_message: wrap('send_message', tools.send_message),
        execute_trip_action: wrap(
          'execute_trip_action',
          tools.execute_trip_action,
        ),
        request_refund: wrap('request_refund', tools.request_refund),
        escalate_incident: wrap('escalate_incident', tools.escalate_incident),
      },
      providerOptions: { openai: { parallelToolCalls: false, store: false } },
      stopWhen: [
        stepCountIs(MAX_STEPS),
        () => calls >= MAX_TOOL_CALLS || auditFailed,
      ],
      output: Output.object({ schema: agentResultSchema }),
      maxRetries: 2,
      maxOutputTokens: 4096,
      abortSignal: signal,
      onStepFinish: async ({ usage }) => {
        inputTokens += usage.inputTokens ?? 0;
        outputTokens += usage.outputTokens ?? 0;
        try {
          await this.prisma.agentRun.update({
            where: { id: runId },
            data: { inputTokens, outputTokens },
          });
        } catch {
          auditFailed = true;
        }
      },
    });

    signal.throwIfAborted();
    if (auditFailed)
      throw new Error('Execution records could not be verified.');
    return result.output;
  }

  private async scopeToolInput<I extends object>(
    name: ToolName,
    input: I,
    incident: IncidentContext,
  ): Promise<I | null> {
    if (
      [
        'search_trips',
        'get_trip_context',
        'search_incidents',
        'search_messages',
      ].includes(name)
    ) {
      const { reporterId, reporterRole, driverOrderId } = incident;
      const driverId =
        incident.driverOrder?.driverId ??
        (reporterRole === 'DRIVER' ? reporterId : undefined);
      const worker =
        reporterRole === 'WORKER' ? { workerId: reporterId } : undefined;
      const customer =
        reporterRole === 'CUSTOMER' ? { customerId: reporterId } : undefined;
      const trip: Prisma.DriverOrderWhereInput = {
        OR: [
          ...(driverOrderId ? [{ id: driverOrderId }] : []),
          ...(driverId ? [{ driverId }] : []),
          ...(worker ? [{ items: { some: worker } }] : []),
          ...(customer ? [{ items: { some: { order: customer } } }] : []),
        ],
      };
      if (name === 'search_trips') return { ...input, scope: trip };
      if (name === 'get_trip_context') {
        const paymentScope: Prisma.PaymentWhereInput =
          driverOrderId || worker || customer
            ? {
                order: {
                  ...customer,
                  ...((driverOrderId || worker) && {
                    items: {
                      some: {
                        ...worker,
                        driverOrderId: driverOrderId ?? undefined,
                      },
                    },
                  }),
                },
              }
            : { id: { in: [] } };
        return { ...input, scope: trip, paymentScope };
      }
      if (name === 'search_incidents') {
        const scope: Prisma.IncidentWhereInput = {
          OR: [
            { id: incident.id },
            { driverOrder: { is: trip } },
            ...(['DRIVER', 'WORKER', 'CUSTOMER'].includes(reporterRole)
              ? [{ reporterId, reporterRole }]
              : []),
          ],
        };
        return { ...input, scope };
      }
      const { participantId, participantIds } = input as {
        participantId?: string;
        participantIds?: string[];
      };
      const requested = [
        ...(participantIds ?? []),
        ...(participantId ? [participantId] : []),
      ];
      const candidates = requested.length
        ? await this.prisma.driver.findMany({
            where: { id: { in: requested }, driverOrders: { some: trip } },
            select: { id: true },
          })
        : [];
      const drivers = [
        ...candidates.map((candidate) => candidate.id),
        ...(driverId ? [driverId] : []),
      ];
      const scope: Prisma.MessageWhereInput = {
        OR: [
          { incidentId: incident.id },
          { driverOrder: { is: trip } },
          {
            incidentId: null,
            driverOrderId: null,
            OR: [
              ...(['DRIVER', 'WORKER', 'CUSTOMER'].includes(reporterRole)
                ? [
                    { senderId: reporterId, senderRole: reporterRole },
                    { recipientId: reporterId, recipientRole: reporterRole },
                  ]
                : []),
              {
                senderRole: 'DRIVER',
                senderId: { in: drivers },
                recipientRole: { in: ['SUPPORT', 'AGENT', 'SYSTEM'] },
              },
              {
                recipientRole: 'DRIVER',
                recipientId: { in: drivers },
                senderRole: { in: ['SUPPORT', 'AGENT', 'SYSTEM'] },
              },
            ],
          },
        ],
      };
      return { ...input, scope };
    }
    if (
      name === 'execute_trip_action' ||
      (name === 'send_message' &&
        'actionRequestId' in input &&
        input.actionRequestId)
    ) {
      const action = await this.prisma.actionRequest.findFirst({
        where: {
          id: String((input as { actionRequestId?: string }).actionRequestId),
          incidentId: incident.id,
        },
      });
      if (!action) return null;
    }

    if (name === 'send_message') {
      if ('messages' in input && Array.isArray(input.messages)) {
        return {
          ...input,
          incidentId: incident.id,
          senderId: AGENT_ID,
          senderRole: 'AGENT',
        };
      }
      if (
        ('confirmation' in input && input.confirmation) ||
        ('kind' in input && input.kind === 'CONFIRMATION_RESPONSE')
      )
        return null;

      const {
        recipientId,
        recipientRole,
        content,
        kind,
        actionRequestId,
        driverOrderId,
      } = input as Partial<Prisma.MessageUncheckedCreateInput>;
      const key = createHash('sha256')
        .update(
          JSON.stringify([
            incident.id,
            recipientId,
            recipientRole,
            content,
            kind,
            actionRequestId,
            driverOrderId,
          ]),
        )
        .digest('hex');
      return {
        ...input,
        incidentId: incident.id,
        senderId: AGENT_ID,
        senderRole: 'AGENT',
        idempotencyKey: `agent:${key}`,
      };
    }

    if (
      name === 'get_resolution_options' ||
      name === 'request_refund' ||
      name === 'escalate_incident'
    ) {
      if ('incidentId' in input && input.incidentId !== incident.id)
        return null;
      if (
        name === 'get_resolution_options' &&
        incident.driverOrderId &&
        'driverOrderId' in input &&
        input.driverOrderId !== incident.driverOrderId
      )
        return null;
      const key = 'idempotencyKey' in input && input.idempotencyKey;
      return {
        ...input,
        incidentId: incident.id,
        ...(key
          ? {
              idempotencyKey: `agent:${createHash('sha256')
                .update(JSON.stringify([incident.id, name, key]))
                .digest('hex')}`,
            }
          : {}),
      };
    }
    return input;
  }
}
