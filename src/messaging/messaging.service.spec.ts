import {
  ActionStatus,
  ConfirmationDecision,
  ParticipantRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MessagingService } from './messaging.service';

describe('MessagingService confirmation validation', () => {
  const service = new MessagingService({} as PrismaService);
  const required = [
    { id: 'P-201', role: ParticipantRole.WORKER },
    { id: 'C-201', role: ParticipantRole.CUSTOMER },
  ];

  it('approves only after every required participant explicitly approves', () => {
    const state = service.evaluateConfirmations(
      required,
      [
        {
          ...required[0],
          decision: ConfirmationDecision.APPROVE,
          messageId: 'M-1',
          confirmedAt: '2026-12-10T10:01:00.000Z',
        },
        {
          ...required[1],
          decision: ConfirmationDecision.APPROVE,
          messageId: 'M-2',
          confirmedAt: '2026-12-10T10:02:00.000Z',
        },
      ],
      new Date('2026-12-10T10:30:00Z'),
      new Date('2026-12-10T10:10:00Z'),
    );

    expect(state.valid).toBe(true);
    expect(state.status).toBe(ActionStatus.APPROVED);
    expect(state.missing).toEqual([]);
  });

  it('rejects the action when a required participant rejects it', () => {
    const state = service.evaluateConfirmations(
      required,
      [
        {
          ...required[0],
          decision: ConfirmationDecision.REJECT,
          messageId: 'M-1',
          confirmedAt: '2026-12-10T10:01:00.000Z',
        },
      ],
      null,
      new Date('2026-12-10T10:10:00Z'),
    );

    expect(state.valid).toBe(false);
    expect(state.status).toBe(ActionStatus.REJECTED);
    expect(state.rejectedBy).toEqual([required[0]]);
  });

  it('counts distinct participant identities and roles rather than approval rows', () => {
    const state = service.evaluateConfirmations(
      required,
      [
        {
          ...required[0],
          decision: 'APPROVE',
          messageId: 'M-1',
          confirmedAt: '2026-12-10T10:01:00Z',
        },
        {
          ...required[0],
          decision: 'APPROVE',
          messageId: 'M-2',
          confirmedAt: '2026-12-10T10:02:00Z',
        },
        {
          ...required[1],
          role: 'WORKER',
          decision: 'APPROVE',
          messageId: 'M-3',
          confirmedAt: '2026-12-10T10:03:00Z',
        },
      ],
      null,
      new Date('2026-12-10T10:10:00Z'),
    );

    expect(state).toMatchObject({
      valid: false,
      status: ActionStatus.PENDING_CONFIRMATION,
      missing: [required[1]],
    });
  });
});
