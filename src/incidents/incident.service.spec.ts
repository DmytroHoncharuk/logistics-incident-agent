import { ActionStatus, ActionType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { IncidentService } from './incident.service';

describe('IncidentService idempotency', () => {
  it('rejects reuse of a refund action key from a different incident', async () => {
    const existing = {
      id: 'ACTION-1',
      incidentId: 'INC-101',
      type: ActionType.REQUEST_REFUND,
      status: ActionStatus.PENDING_CONFIRMATION,
      idempotencyKey: 'refund:INC-101:PAY-101',
    };
    const prisma = {
      actionRequest: {
        findUnique: jest.fn().mockResolvedValue(existing),
      },
    };
    const service = new IncidentService(prisma as unknown as PrismaService);

    await expect(
      service.createRefundRequest({
        incidentId: 'INC-OTHER',
        paymentId: 'PAY-101',
        reason: 'Evidence requires policy review.',
        evidenceRefs: ['E-102', 'M101', 'M102'],
        idempotencyKey: 'refund:INC-101:PAY-101',
      }),
    ).rejects.toMatchObject({ code: 'ACTION_SCOPE_MISMATCH' });
  });
});
