import { Module } from '@nestjs/common';
import { LogisticsToolsService } from '../ai-tools/logistics-tools.service';
import { IncidentService } from '../incidents/incident.service';
import { LogisticsService } from '../logistics/logistics.service';
import { MessagingService } from '../messaging/messaging.service';

@Module({
  providers: [
    LogisticsService,
    IncidentService,
    MessagingService,
    LogisticsToolsService,
  ],
  exports: [
    LogisticsService,
    IncidentService,
    MessagingService,
    LogisticsToolsService,
  ],
})
export class DomainModule {}
