import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AgentService } from './agent/agent.service';
import { LogisticsToolsService } from './ai-tools/logistics-tools.service';
import { AppController } from './app.controller';
import { IncidentExecutionService } from './incidents/incident-execution.service';
import { IncidentService } from './incidents/incident.service';
import { IncidentsController } from './incidents/incidents.controller';
import { LogisticsService } from './logistics/logistics.service';
import { MessagingService } from './messaging/messaging.service';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule],
  controllers: [AppController, IncidentsController],
  providers: [
    AgentService,
    IncidentExecutionService,
    IncidentService,
    LogisticsService,
    MessagingService,
    LogisticsToolsService,
  ],
})
export class AppModule {}
