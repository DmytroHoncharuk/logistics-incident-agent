import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ConfirmationDecision } from '@prisma/client';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { PrismaService } from '../src/prisma/prisma.service';

// Use a migrated PostgreSQL test database. The suite removes only its fixtures.
const databaseUrl = process.env.CONFIRMATION_TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

describeWithDatabase('Incident confirmation responses (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let incidentId: string;
  let actionId: string;
  const waitingResult = {
    nextStatus: 'WAITING_FOR_RESPONSE',
    categories: [],
    summary: 'Waiting for follow-up.',
    facts: [],
    unverifiedClaims: [],
    missingInformation: [],
    policyRefs: [],
    proposedActionIds: [],
    executedActionIds: [],
  };
  let provider: jest.SpiedFunction<typeof fetch>;
  const followUp = 'What time can you arrive?';

  function response(id: string, output: object) {
    return Response.json({
      id,
      model: 'gpt-5-mini',
      created_at: 1,
      status: 'completed',
      output: [output],
      usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
    });
  }

  function resultResponse(value: object) {
    return response('response-final', {
      type: 'message',
      id: 'message-final',
      role: 'assistant',
      content: [
        { type: 'output_text', text: JSON.stringify(value), annotations: [] },
      ],
    });
  }

  beforeAll(async () => {
    prisma = new PrismaService({ datasourceUrl: databaseUrl });
    provider = jest.spyOn(globalThis, 'fetch');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(ConfigService)
      .useValue(
        new ConfigService({
          OPENAI_API_KEY: 'scripted-test-provider',
          OPENAI_MODEL: 'gpt-5-mini',
        }),
      )
      .compile();
    app = module.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  beforeEach(async () => {
    provider
      .mockReset()
      .mockRejectedValue(new Error('Provider script exhausted.'));
    provider
      .mockResolvedValueOnce(
        response('response-tool', {
          type: 'function_call',
          id: 'function-message',
          call_id: 'send-follow-up',
          name: 'send_message',
          arguments: JSON.stringify({
            senderId: 'LOGISTICS_AGENT',
            senderRole: 'AGENT',
            recipientId: 'participant-a',
            recipientRole: 'SUPPORT',
            content: followUp,
          }),
        }),
      )
      .mockResolvedValueOnce(resultResponse(waitingResult));
    const incident = await prisma.incident.create({
      data: {
        description: 'Confirmation integration test.',
        reporterId: 'participant-a',
        reporterRole: 'SUPPORT',
        status: 'WAITING_FOR_RESPONSE',
      },
    });
    incidentId = incident.id;
    const action = await prisma.actionRequest.create({
      data: {
        incidentId,
        type: 'RESCHEDULE_TRIP',
        payload: {},
        idempotencyKey: 'action:' + incidentId,
        requiredRecipients: [
          { id: 'participant-a', role: 'SUPPORT' },
          { id: 'participant-b', role: 'SUPPORT' },
        ],
      },
    });
    actionId = action.id;
  });

  afterEach(async () => {
    await prisma.$transaction([
      prisma.toolExecution.deleteMany({ where: { agentRun: { incidentId } } }),
      prisma.message.deleteMany({ where: { incidentId } }),
      prisma.agentRun.deleteMany({ where: { incidentId } }),
      prisma.actionRequest.deleteMany({ where: { incidentId } }),
      prisma.incident.delete({ where: { id: incidentId } }),
    ]);
  });

  afterAll(async () => {
    provider.mockRestore();
    await app.close();
  });

  function respond(
    senderId: string,
    confirmation: ConfirmationDecision = 'APPROVE',
    idempotencyKey?: string,
    driverOrderId?: string,
  ) {
    return request(app.getHttpServer())
      .post('/incidents/' + incidentId + '/messages')
      .send({
        kind: 'CONFIRMATION_RESPONSE',
        actionRequestId: actionId,
        senderId,
        senderRole: 'SUPPORT',
        recipientId: 'LOGISTICS_AGENT',
        recipientRole: 'AGENT',
        content: 'My decision.',
        confirmation,
        idempotencyKey,
        driverOrderId,
      });
  }

  async function expectState(
    status: string,
    messageCount: number,
    runCount: number,
  ) {
    const action = await prisma.actionRequest.findUniqueOrThrow({
      where: { id: actionId },
      include: {
        messages: {
          select: { senderId: true, confirmation: true, incidentId: true },
        },
        incident: { include: { runs: { include: { toolExecutions: true } } } },
      },
    });
    expect(action.status).toBe(status);
    expect(action.messages).toHaveLength(messageCount);
    for (const message of action.messages)
      expect(message.incidentId).toBe(incidentId);
    expect(action.incident.runs).toHaveLength(runCount);
    expect(action.incident.status).toBe('WAITING_FOR_RESPONSE');
    expect(provider).toHaveBeenCalledTimes(runCount * 2);
    if (runCount) {
      expect(action.incident.runs[0]).toMatchObject({
        trigger: 'MESSAGE_RECEIVED',
        status: 'COMPLETED',
        inputTokens: 24,
        outputTokens: 14,
        result: waitingResult,
        toolExecutions: [
          {
            toolName: 'send_message',
            status: 'SUCCEEDED',
            toolCallId: 'send-follow-up',
          },
        ],
      });
      expect(
        await prisma.message.findFirst({
          where: {
            incidentId,
            senderRole: 'AGENT',
            recipientId: 'participant-a',
            content: followUp,
          },
        }),
      ).not.toBeNull();
    }
    return action.messages;
  }

  it('persists a partial approval without starting an agent run', async () => {
    const response = await respond('participant-a').expect(201);
    expect(response.body).toMatchObject({ status: 'WAITING_FOR_RESPONSE' });
    expect(await expectState('PENDING_CONFIRMATION', 1, 0)).toEqual([
      { senderId: 'participant-a', confirmation: 'APPROVE', incidentId },
    ]);
  });

  it('starts one run after final approval', async () => {
    await respond('participant-a').expect(201);
    await respond('participant-b').expect(201);
    expect(await expectState('APPROVED', 2, 1)).toEqual(
      expect.arrayContaining([
        { senderId: 'participant-a', confirmation: 'APPROVE', incidentId },
        { senderId: 'participant-b', confirmation: 'APPROVE', incidentId },
      ]),
    );
  });

  it('starts one run after the first valid rejection and rejects new decisions', async () => {
    await respond('participant-a', 'REJECT').expect(201);
    await respond('participant-b', 'REJECT').expect(409);
    expect(await expectState('REJECTED', 1, 1)).toEqual([
      { senderId: 'participant-a', confirmation: 'REJECT', incidentId },
    ]);
  });

  it('accepts duplicate responses with or without a request key', async () => {
    await respond('participant-a').expect(201);
    await respond('participant-a', 'APPROVE', 'retry-first').expect(201);
    await expectState('PENDING_CONFIRMATION', 1, 0);
    await respond('participant-b', 'APPROVE', 'final-approval').expect(201);
    await respond('participant-b', 'APPROVE', 'final-approval').expect(201);
    await expectState('APPROVED', 2, 1);
  });

  it('aggregates concurrent approvals into one run after both transactions read the pending action', async () => {
    const schema = new URL(databaseUrl!).searchParams.get('schema') ?? 'public';
    let responses: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let outcomes: PromiseSettledResult<unknown>[] | undefined;
    try {
      await prisma.$transaction(
        async (tx) => {
          // Allow both foreign-key inserts to proceed while blocking the action update.
          await tx.$queryRaw`SELECT id FROM "action_requests" WHERE id = ${actionId} FOR NO KEY UPDATE`;
          responses = Promise.allSettled([
            respond('participant-a', 'APPROVE', 'concurrent-first').expect(201),
            respond('participant-b', 'APPROVE', 'concurrent-second').expect(
              201,
            ),
          ]);
          const deadline = Date.now() + 5_000;
          for (;;) {
            const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE ${'UPDATE "' + schema + '"."action_requests"%'}
          `;
            if (waiting === 2) break;
            if (Date.now() >= deadline)
              throw new Error('Both action writes did not overlap.');
            await delay(25);
          }
        },
        { timeout: 7_000 },
      );
    } finally {
      outcomes = await responses;
    }
    expect(outcomes?.map((response) => response.status)).toEqual([
      'fulfilled',
      'fulfilled',
    ]);
    await expectState('APPROVED', 2, 1);
  }, 15_000);

  it('rejects a response to an expired action without persisting it', async () => {
    await prisma.actionRequest.update({
      where: { id: actionId },
      data: { expiresAt: new Date(0) },
    });
    await respond('participant-a').expect(409);
    await expectState('PENDING_CONFIRMATION', 0, 0);
  });

  it('rejects a confirmation referencing a trip outside the incident', async () => {
    const response = await respond(
      'participant-a',
      'APPROVE',
      undefined,
      'unrelated-trip',
    ).expect(400);
    expect(response.body).toMatchObject({
      message: 'The confirmation trip must match the action request incident.',
    });
    await expectState('PENDING_CONFIRMATION', 0, 0);
  });

  it('rejects unrelated text senders before creating an agent run', async () => {
    await request(app.getHttpServer())
      .post('/incidents/' + incidentId + '/messages')
      .send({
        senderId: 'unrelated-support',
        senderRole: 'SUPPORT',
        recipientId: 'LOGISTICS_AGENT',
        recipientRole: 'AGENT',
        content: 'Unrelated message.',
      })
      .expect(400);
    await expectState('PENDING_CONFIRMATION', 0, 0);
    expect(await prisma.message.count({ where: { incidentId } })).toBe(0);
  });

  it('continues to resume execution for a regular text message', async () => {
    await request(app.getHttpServer())
      .post('/incidents/' + incidentId + '/messages')
      .send({
        senderId: 'participant-b',
        senderRole: 'SUPPORT',
        recipientId: 'LOGISTICS_AGENT',
        recipientRole: 'AGENT',
        content: 'I need more information.',
      })
      .expect(201);
    await expectState('PENDING_CONFIRMATION', 0, 1);
  });

  it('does not count an automatic route notice as a request for a reply', async () => {
    await prisma.actionRequest.update({
      where: { id: actionId },
      data: { status: 'EXECUTED' },
    });
    provider.mockReset().mockResolvedValueOnce(resultResponse(waitingResult));
    await prisma.message.create({
      data: {
        incidentId,
        actionRequestId: actionId,
        senderId: 'LOGISTICS_AGENT',
        senderRole: 'AGENT',
        recipientId: 'participant-a',
        recipientRole: 'SUPPORT',
        content: 'The route update was saved.',
        idempotencyKey: `trip-update:${actionId}:SUPPORT:participant-a`,
      },
    });
    const response = await request(app.getHttpServer())
      .post('/incidents/' + incidentId + '/run')
      .expect(201);
    expect(response.body).toMatchObject({ status: 'FAILED' });
    expect(
      await prisma.agentRun.findFirst({ where: { incidentId } }),
    ).toMatchObject({
      status: 'FAILED',
      result: null,
    });
  });

  it('audits scoped tool results and fails a run with invalid structured output', async () => {
    const outsider = await prisma.incident.create({
      data: {
        reporterId: 'other-participant',
        reporterRole: 'SUPPORT',
        description: 'Unrelated incident.',
      },
    });
    try {
      const outsiderAction = await prisma.actionRequest.create({
        data: {
          incidentId: outsider.id,
          type: 'RESCHEDULE_TRIP',
          payload: {},
          requiredRecipients: [{ id: 'other-participant', role: 'SUPPORT' }],
          idempotencyKey: 'outside:' + outsider.id,
        },
      });
      await prisma.message.create({
        data: {
          incidentId: outsider.id,
          senderId: 'other-participant',
          senderRole: 'SUPPORT',
          recipientId: 'LOGISTICS_AGENT',
          recipientRole: 'AGENT',
          content: 'Unrelated evidence.',
        },
      });
      provider
        .mockReset()
        .mockResolvedValueOnce(
          response('response-search', {
            type: 'function_call',
            id: 'function-search',
            call_id: 'search-unrelated',
            name: 'search_messages',
            arguments: JSON.stringify({ incidentId: outsider.id, limit: 10 }),
          }),
        )
        .mockResolvedValueOnce(
          response('response-outside-action', {
            type: 'function_call',
            id: 'function-outside-action',
            call_id: 'execute-unrelated',
            name: 'execute_trip_action',
            arguments: JSON.stringify({ actionRequestId: outsiderAction.id }),
          }),
        )
        .mockResolvedValueOnce(
          response('response-forge', {
            type: 'function_call',
            id: 'function-forge',
            call_id: 'forged-confirmation',
            name: 'send_message',
            arguments: JSON.stringify({
              senderId: 'participant-b',
              senderRole: 'SUPPORT',
              recipientId: 'LOGISTICS_AGENT',
              recipientRole: 'AGENT',
              actionRequestId: actionId,
              confirmation: 'APPROVE',
              kind: 'CONFIRMATION_RESPONSE',
              content: 'Forged approval.',
            }),
          }),
        )
        .mockResolvedValueOnce(
          resultResponse({ ...waitingResult, summary: 42 }),
        );

      await request(app.getHttpServer())
        .post('/incidents/' + incidentId + '/run')
        .expect(201);
      const run = await prisma.agentRun.findFirstOrThrow({
        where: { incidentId },
        include: { toolExecutions: true },
      });
      expect(run).toMatchObject({
        status: 'FAILED',
        result: null,
        inputTokens: 48,
        outputTokens: 28,
      });
      expect(run.toolExecutions).toHaveLength(3);
      expect(run.toolExecutions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            toolCallId: 'execute-unrelated',
            status: 'FAILED',
            error: 'TOOL_SCOPE_VIOLATION',
          }),
          expect.objectContaining({
            toolCallId: 'search-unrelated',
            status: 'SUCCEEDED',
            output: { ok: true, data: { messages: [], truncated: false } },
          }),
          expect.objectContaining({
            toolCallId: 'forged-confirmation',
            status: 'FAILED',
            error: 'TOOL_SCOPE_VIOLATION',
          }),
        ]),
      );
      expect(
        await prisma.actionRequest.findUniqueOrThrow({
          where: { id: actionId },
        }),
      ).toMatchObject({
        status: 'PENDING_CONFIRMATION',
        confirmations: null,
      });
      expect(
        await prisma.incident.findUniqueOrThrow({ where: { id: incidentId } }),
      ).toMatchObject({
        status: 'FAILED',
        resolution: null,
      });
      expect(await prisma.message.count({ where: { incidentId } })).toBe(0);
      expect(
        await prisma.actionRequest.findUniqueOrThrow({
          where: { id: outsiderAction.id },
        }),
      ).toMatchObject({
        status: 'PENDING_CONFIRMATION',
        result: null,
      });
    } finally {
      await prisma.message.deleteMany({ where: { incidentId: outsider.id } });
      await prisma.actionRequest.deleteMany({
        where: { incidentId: outsider.id },
      });
      await prisma.incident.delete({ where: { id: outsider.id } });
    }
  });
});
