import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import {
  IncidentCategory,
  IncidentStatus,
  ParticipantRole,
  Prisma,
} from '@prisma/client';
import { z } from 'zod';
import { DomainError } from '../common/domain-error';
import { sendMessageSchema } from '../messaging/message.schemas';
import { PrismaService } from '../prisma/prisma.service';
import { IncidentExecutionService } from './incident-execution.service';
import { incidentSearchSchema } from './incident-search.schema';
import { IncidentService } from './incident.service';

const createSchema = z.strictObject({
  reporterId: z.string().trim().min(1),
  reporterRole: z.enum(ParticipantRole),
  description: z.string().trim().min(1).max(4000),
  driverOrderId: z.string().min(1).optional(),
  categories: z.array(z.enum(IncidentCategory)).optional(),
  context: z.record(z.string(), z.json()).optional(),
});

const messageSchema = sendMessageSchema
  .omit({ incidentId: true })
  .strict()
  .refine((message) => !['AGENT', 'SYSTEM'].includes(message.senderRole), {
    message: 'An inbound message must come from a participant.',
    path: ['senderRole'],
  });

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new BadRequestException(
    result.error.issues.map(({ path, message }) =>
      path.length ? `${path.join('.')}: ${message}` : message,
    ),
  );
}

function swaggerBody(schema: z.ZodType): SchemaObject {
  return z.toJSONSchema(schema, {
    target: 'openapi-3.0',
    io: 'input',
  }) as SchemaObject;
}

@ApiTags('Incidents')
@Controller('incidents')
export class IncidentsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly incidents: IncidentService,
    private readonly execution: IncidentExecutionService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List incidents' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'status', required: false, enum: IncidentStatus })
  list(@Query('limit') limit?: string, @Query('status') status?: string) {
    const filters = parse(incidentSearchSchema, {
      limit: limit === undefined ? undefined : Number(limit),
      statuses: status === undefined ? undefined : [status],
    });
    return this.incidents.searchIncidents({
      limit: filters.limit,
      statuses: filters.statuses,
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get incident, messages, actions, and recent runs' })
  detail(@Param('id') id: string) {
    return this.respond(() => this.incidents.getIncident(id));
  }

  @Post()
  @ApiOperation({
    summary: 'Create an incident and execute the agent synchronously',
  })
  @ApiBody({
    schema: swaggerBody(
      createSchema.extend({ context: z.looseObject({}).optional() }),
    ),
  })
  async create(@Body() body: unknown) {
    const data = parse(createSchema, body);
    return this.respond(async () => {
      const incident = await this.prisma.incident.create({
        data,
      });
      return this.execution.run(incident.id, 'INCIDENT_CREATED');
    });
  }

  @Post(':id/run')
  @ApiOperation({
    summary: 'Run or retry an existing incident, including a seeded incident',
  })
  run(@Param('id') id: string) {
    return this.respond(() => this.execution.run(id, 'MANUAL_RETRY'));
  }

  @Post(':id/messages')
  @ApiOperation({
    summary: 'Record an inbound message or confirmation and resume when needed',
  })
  @ApiBody({ schema: swaggerBody(messageSchema) })
  message(@Param('id') id: string, @Body() body: unknown) {
    const input = parse(messageSchema, body);
    return this.respond(() =>
      this.execution.run(id, 'MESSAGE_RECEIVED', input),
    );
  }

  private async respond<T>(operation: () => Promise<T>) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof DomainError) {
        if (error.code.endsWith('_NOT_FOUND'))
          throw new NotFoundException(error.message);
        if (
          error.code === 'ACTION_NOT_CONFIRMABLE' ||
          error.code === 'ACTION_EXPIRED'
        )
          throw new ConflictException(error.message);
        throw new BadRequestException(error.message);
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2003')
          throw new BadRequestException('A referenced record does not exist.');
        if (error.code === 'P2002' || error.code === 'P2034') {
          throw new ConflictException(
            'The request conflicts with another operation.',
          );
        }
      }
      throw error;
    }
  }
}
