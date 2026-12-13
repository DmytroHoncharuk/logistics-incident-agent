import { Injectable } from '@nestjs/common';
import { tool } from 'ai';
import { IncidentService } from '../incidents/incident.service';
import { toolInputSchemas } from './tool-input.schemas';
import { runToolSafely } from './tool-result';

@Injectable()
export class IncidentToolsService {
  constructor(private readonly incidents: IncidentService) {}

  readonly tools = {
    search_incidents: tool({
      description:
        'Search current or historical incidents by participant, driver, status, category, and date range. Use prior incidents as evidence of recorded history, not proof that a new complaint is true.',
      inputSchema: toolInputSchemas.searchIncidents,
      execute: async (input) =>
        runToolSafely(() =>
          this.incidents.searchIncidents({
            ...input,
            from: input.from ? new Date(input.from) : undefined,
            to: input.to ? new Date(input.to) : undefined,
          }),
        ),
    }),
    request_refund: tool({
      description:
        'Create a refund request for a successful charge using explicit evidence and required approvers. This records a proposal only; it never moves money and never invents an amount or compensation rule.',
      inputSchema: toolInputSchemas.requestRefund,
      execute: async (input) =>
        runToolSafely(() =>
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
        runToolSafely(() => this.incidents.escalateIncident(input)),
    }),
  };
}
