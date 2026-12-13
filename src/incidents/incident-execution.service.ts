import { ConflictException, Injectable } from '@nestjs/common';
import {
  AgentRun,
  AgentRunTrigger,
  IncidentStatus,
  MessageKind,
  Prisma,
} from '@prisma/client';
import { createHash } from 'node:crypto';
import { AgentService } from '../agent/agent.service';
import { AGENT_ID } from '../agent/agent.prompt';
import { DomainError } from '../common/domain-error';
import {
  MessagingService,
  type SendMessageInput,
} from '../messaging/messaging.service';
import { PrismaService } from '../prisma/prisma.service';
import { IncidentService } from './incident.service';

@Injectable()
export class IncidentExecutionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly incidents: IncidentService,
    private readonly messaging: MessagingService,
    private readonly agent: AgentService,
  ) {}

  async run(id: string, trigger: AgentRunTrigger, message?: SendMessageInput) {
    if (message?.kind === MessageKind.CONFIRMATION_RESPONSE) {
      const run = await this.confirmAndClaim(id, trigger, message);
      return run ? this.executeRun(id, run) : this.incidents.getIncident(id);
    }

    const initial = await this.prisma.incident.findUnique({
      where: { id },
      select: { status: true, updatedAt: true },
    });
    if (!initial) {
      throw new DomainError('INCIDENT_NOT_FOUND', 'Incident was not found.');
    }
    this.assertRunnable(initial.status);
    if (message) await this.messaging.assertIncidentMessageSender(id, message);

    const run = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.incident.updateMany({
        where: { id, status: initial.status, updatedAt: initial.updatedAt },
        data: { status: 'IN_PROGRESS' },
      });
      if (!claim.count)
        throw new ConflictException('The incident changed. Retry the request.');
      return tx.agentRun.create({
        data: { incidentId: id, trigger, model: this.agent.model },
      });
    });

    if (message) {
      let replay: boolean;
      try {
        const received = await this.messaging.sendMessage({
          ...message,
          incidentId: id,
          idempotencyKey: message.idempotencyKey
            ? `inbound:${createHash('sha256')
                .update(JSON.stringify([id, message.idempotencyKey]))
                .digest('hex')}`
            : undefined,
        });
        replay = received.idempotentReplay;
      } catch (error) {
        await this.releaseClaim(id, run.id, initial.status);
        throw error;
      }
      if (replay) {
        await this.releaseClaim(id, run.id, initial.status);
        return this.incidents.getIncident(id);
      }
    }

    return this.executeRun(id, run);
  }

  private async confirmAndClaim(
    id: string,
    trigger: AgentRunTrigger,
    message: SendMessageInput,
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.prisma.$transaction(
          async (tx) => {
            const incident = await tx.incident.findUnique({
              where: { id },
              select: { status: true },
            });
            if (!incident) {
              throw new DomainError(
                'INCIDENT_NOT_FOUND',
                'Incident was not found.',
              );
            }

            const received = await this.messaging.recordConfirmation(
              {
                ...message,
                incidentId: id,
                idempotencyKey: message.idempotencyKey
                  ? `confirmation:${createHash('sha256')
                      .update(
                        JSON.stringify([
                          id,
                          message.actionRequestId,
                          message.senderId,
                          message.senderRole,
                          message.idempotencyKey,
                        ]),
                      )
                      .digest('hex')}`
                  : undefined,
              },
              tx,
            );
            if (received.idempotentReplay) return null;

            this.assertRunnable(incident.status);
            if (received.confirmationState.status === 'PENDING_CONFIRMATION') {
              if (incident.status !== 'WAITING_FOR_RESPONSE') {
                await this.incidents.transitionState(
                  id,
                  'IN_PROGRESS',
                  undefined,
                  { client: tx },
                );
                await this.incidents.transitionState(
                  id,
                  'WAITING_FOR_RESPONSE',
                  undefined,
                  { client: tx },
                );
              }
              return null;
            }

            await this.incidents.transitionState(id, 'IN_PROGRESS', undefined, {
              client: tx,
            });
            return tx.agentRun.create({
              data: { incidentId: id, trigger, model: this.agent.model },
            });
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      } catch (error) {
        if (
          attempt >= 3 ||
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          !['P2034', 'P2002'].includes(error.code)
        )
          throw error;
      }
    }
  }

  private assertRunnable(status: IncidentStatus) {
    if (status === 'RESOLVED' || status === 'ESCALATED') {
      throw new ConflictException('The incident is already closed.');
    }
    if (status === 'IN_PROGRESS') {
      throw new ConflictException('The incident already has an active run.');
    }
  }

  private async executeRun(id: string, run: AgentRun) {
    try {
      const incident = await this.incidents.getAgentContext(id);
      const result = await this.agent.execute(run.id, incident, run.model);
      await this.prisma.$transaction(async (tx) => {
        const actions = await tx.actionRequest.findMany({
          where: { incidentId: id },
        });
        const pending = actions.filter(
          (action) =>
            ['PENDING_CONFIRMATION', 'APPROVED'].includes(action.status) &&
            (!action.expiresAt || action.expiresAt > new Date()),
        );
        const escalated = actions.some(
          (action) =>
            action.type === 'ESCALATE_INCIDENT' && action.status === 'EXECUTED',
        );

        if (escalated) result.nextStatus = 'ESCALATED';
        if (
          (!escalated && result.nextStatus === 'ESCALATED') ||
          (result.nextStatus === 'RESOLVED' && pending.length > 0) ||
          result.proposedActionIds.some(
            (ref) =>
              !actions.some(
                (action) => action.id === ref && action.status !== 'EXECUTED',
              ),
          ) ||
          result.executedActionIds.some(
            (ref) =>
              !actions.some(
                (action) => action.id === ref && action.status === 'EXECUTED',
              ),
          )
        ) {
          throw new Error('The agent result contradicts recorded actions.');
        }

        if (
          result.nextStatus === 'WAITING_FOR_RESPONSE' &&
          !pending.some((action) => action.status === 'PENDING_CONFIRMATION')
        ) {
          const latest = await tx.message.findFirst({
            where: {
              incidentId: id,
              OR: [
                { idempotencyKey: null },
                { idempotencyKey: { not: { startsWith: 'trip-update:' } } },
              ],
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          });
          if (
            !latest ||
            latest.senderId !== AGENT_ID ||
            latest.senderRole !== 'AGENT'
          ) {
            throw new Error('There is no outstanding participant request.');
          }
        }

        const completedAt = new Date();
        await this.incidents.transitionState(id, result.nextStatus, result, {
          client: tx,
          categories: [...new Set(result.categories)],
        });
        await tx.agentRun.update({
          where: { id: run.id },
          data: { status: 'COMPLETED', result, completedAt },
        });
      });
    } catch {
      await this.prisma.$transaction([
        this.prisma.toolExecution.updateMany({
          where: { agentRunId: run.id, status: 'RUNNING' },
          data: { status: 'FAILED', error: 'TOOL_EXECUTION_INTERRUPTED' },
        }),
        this.prisma.agentRun.update({
          where: { id: run.id },
          data: {
            status: 'FAILED',
            completedAt: new Date(),
            error: 'Agent execution did not produce a verifiable result.',
          },
        }),
        this.prisma.incident.updateMany({
          where: { id, status: 'IN_PROGRESS' },
          data: { status: 'FAILED' },
        }),
      ]);
    }

    return this.incidents.getIncident(id);
  }

  private async releaseClaim(
    id: string,
    runId: string,
    status: IncidentStatus,
  ) {
    await this.prisma.$transaction([
      this.prisma.agentRun.delete({ where: { id: runId } }),
      this.prisma.incident.update({ where: { id }, data: { status } }),
    ]);
  }
}
