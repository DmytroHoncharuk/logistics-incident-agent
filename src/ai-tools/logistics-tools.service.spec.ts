import { IncidentService } from '../incidents/incident.service';
import { LogisticsService } from '../logistics/logistics.service';
import { MessagingService } from '../messaging/messaging.service';
import { LogisticsToolsService } from './logistics-tools.service';

describe('LogisticsToolsService', () => {
  it('preserves exactly the nine agreed tools', () => {
    const service = new LogisticsToolsService(
      {} as LogisticsService,
      {} as IncidentService,
      {} as MessagingService,
    );

    expect(Object.keys(service.tools).sort()).toEqual(
      [
        'get_trip_context',
        'search_trips',
        'search_messages',
        'search_incidents',
        'get_resolution_options',
        'send_message',
        'execute_trip_action',
        'request_refund',
        'escalate_incident',
      ].sort(),
    );
  });
});
