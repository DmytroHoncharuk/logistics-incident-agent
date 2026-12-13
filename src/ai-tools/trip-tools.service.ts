import { Injectable } from '@nestjs/common';
import { tool } from 'ai';
import { LogisticsService } from '../logistics/logistics.service';
import { toolInputSchemas } from './tool-input.schemas';
import { runToolSafely } from './tool-result';

@Injectable()
export class TripToolsService {
  constructor(private readonly logistics: LogisticsService) {}

  readonly tools = {
    get_trip_context: tool({
      description:
        'Retrieve trip identity and status. Use include to request only relevant sections: schedule, driver, vehicle, items, stops, events, gps, payments. Omit include for the full trip bundle.',
      inputSchema: toolInputSchemas.getTripContext,
      execute: async (input) =>
        runToolSafely(() => this.logistics.getTripContext(input)),
    }),
    search_trips: tool({
      description:
        'Search trips by driver, worker, customer, status, or scheduled date range. Use this for discovery; results are bounded and contain structured trip participants and stops.',
      inputSchema: toolInputSchemas.searchTrips,
      execute: async (input) =>
        runToolSafely(() =>
          this.logistics.searchTrips({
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
        runToolSafely(() =>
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
    execute_trip_action: tool({
      description:
        'Execute one approved trip action. The backend revalidates feasibility and applies the change idempotently. A saved route update or reschedule includes persisted participant notices. A route update is a plan change; verify trip completion separately.',
      inputSchema: toolInputSchemas.executeTripAction,
      execute: async ({ actionRequestId }) =>
        runToolSafely(() => this.logistics.executeTripAction(actionRequestId)),
    }),
  };
}
