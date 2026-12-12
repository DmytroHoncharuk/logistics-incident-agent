import { Test } from '@nestjs/testing';
import { AppController } from './app.controller';

describe('AppController', () => {
  it('returns the health status', async () => {
    const module = await Test.createTestingModule({
      controllers: [AppController],
    }).compile();

    expect(module.get(AppController).getHealth()).toEqual({ status: 'ok' });
  });
});
