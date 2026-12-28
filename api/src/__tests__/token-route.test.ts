import express from 'express';
import request from 'supertest';
import lendingRoutes from '../routes/lending.routes';
import { errorHandler } from '../middleware/errorHandler';

const app = express();
app.use(express.json());
app.use('/api/lending', lendingRoutes);
app.use(errorHandler);

const VALID_ACCOUNT = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
const VALID_CONTRACT = 'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR';

describe('POST /api/lending/token validation', () => {
  it('issues a token for a valid wallet address and supported network', async () => {
    const response = await request(app)
      .post('/api/lending/token')
      .send({ address: VALID_ACCOUNT, network: 'testnet' });

    expect(response.status).toBe(200);
    expect(response.body.token).toEqual(expect.any(String));
  });

  it('rejects a same-length G address with an invalid checksum using the standard error shape', async () => {
    const response = await request(app)
      .post('/api/lending/token')
      .send({ address: `G${'X'.repeat(55)}` });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      error: expect.stringContaining('address'),
    });
  });

  it('rejects contract addresses because bearer tokens authenticate wallets', async () => {
    const response = await request(app)
      .post('/api/lending/token')
      .send({ address: VALID_CONTRACT });

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error).toContain('Stellar account address');
  });

  it('rejects unsupported networks and unknown body fields', async () => {
    const unsupportedNetwork = await request(app)
      .post('/api/lending/token')
      .send({ address: VALID_ACCOUNT, network: 'futurenet' });
    const extraField = await request(app)
      .post('/api/lending/token')
      .send({ address: VALID_ACCOUNT, extra: true });

    expect(unsupportedNetwork.status).toBe(400);
    expect(unsupportedNetwork.body.success).toBe(false);
    expect(extraField.status).toBe(400);
    expect(extraField.body.success).toBe(false);
  });
});
