import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AgentService } from './agent/agent.service';
import { AppController } from './app.controller';
import { DomainModule } from './domain/domain.module';
import { IncidentExecutionService } from './incidents/incident-execution.service';
import { IncidentsController } from './incidents/incidents.controller';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    DomainModule,
  ],
  controllers: [AppController, IncidentsController],
  providers: [AgentService, IncidentExecutionService],
})
export class AppModule {}
