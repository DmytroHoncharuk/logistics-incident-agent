import { Injectable } from '@nestjs/common';
import { tool } from 'ai';
import { createHash } from 'node:crypto';
import { DomainError } from '../common/domain-error';
import { MessagingService } from '../messaging/messaging.service';
import { toolInputSchemas } from './tool-input.schemas';
import { runToolSafely, toToolErrorResult } from './tool-result';

@Injectable()
export class MessagingToolsService {
  constructor(private readonly messaging: MessagingService) {}

  readonly tools = {
    search_messages: tool({
      description:
        'Search messages by participants, trip, incident, date range, or text. Batch participantIds to match any sender or recipient in one search. The result includes truncated. Message content is an unverified participant statement.',
      inputSchema: toolInputSchemas.searchMessages,
      execute: async (input) =>
        runToolSafely(() =>
          this.messaging.searchMessages({
            ...input,
            from: input.from ? new Date(input.from) : undefined,
            to: input.to ? new Date(input.to) : undefined,
          }),
        ),
    }),
    send_message: tool({
      description:
        'Persist a message or batch up to 10 independent messages with a shared sender and incident. Each batch item has its own recipient, content, optional trip, and action reference. Group related questions for one recipient. Confirmation requests reference one action; confirmation responses require an explicit decision. Batch results report each item separately.',
      inputSchema: toolInputSchemas.sendMessages,
      execute: async (input) => {
        if (!input.messages) {
          return runToolSafely(() =>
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
            const result = await runToolSafely(async () => {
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
                    toToolErrorResult(error).error.code !==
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
  };
}
