import { ConflictException, Injectable } from '@nestjs/common';
import { AgentRunTrigger } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AgentService } from '../agent/agent.service';
import { AGENT_ID } from '../agent/agent.prompt';
import { DomainError } from '../domain/domain-error';
import {
  MessagingService,
  SendMessageInput,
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
    const initial = await this.prisma.incident.findUnique({
      where: { id },
      select: { status: true, updatedAt: true },
    });
    if (!initial) {
      throw new DomainError('INCIDENT_NOT_FOUND', 'Incident was not found.');
    }
    if (initial.status === 'RESOLVED' || initial.status === 'ESCALATED') {
      throw new ConflictException('The incident is already closed.');
    }
    if (initial.status === 'IN_PROGRESS') {
      throw new ConflictException('The incident already has an active run.');
    }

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
            where: { incidentId: id },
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
        await tx.incident.update({
          where: { id },
          data: {
            status: result.nextStatus,
            categories: [...new Set(result.categories)],
            resolution: result,
            resolvedAt: result.nextStatus === 'RESOLVED' ? completedAt : null,
          },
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
    status: 'OPEN' | 'WAITING_FOR_RESPONSE' | 'FAILED',
  ) {
    await this.prisma.$transaction([
      this.prisma.agentRun.delete({ where: { id: runId } }),
      this.prisma.incident.update({ where: { id }, data: { status } }),
    ]);
  }
}
