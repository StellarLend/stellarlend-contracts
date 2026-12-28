import request from 'supertest';
import { StrKey } from '@stellar/stellar-sdk';
import app from '../app';
import { config } from '../config';
import { StellarService } from '../services/stellar.service';

jest.mock('../services/stellar.service', () => ({
  StellarService: jest.fn().mockImplementation(() => ({
    getAmmQuote: jest.fn(),
    getAmmPool: jest.fn(),
  })),
}));

describe('AMM routes', () => {
  const originalContractId = config.stellar.ammContractId;

  afterAll(() => {
    config.stellar.ammContractId = originalContractId;
  });

  it('returns a quote with decimal string i128 values', async () => {
    config.stellar.ammContractId = StrKey.encodeContract(Buffer.alloc(32));
    for (const service of (StellarService as unknown as jest.Mock).mock.results.map(r => r.value)) {
      if (typeof service?.getAmmQuote === 'function') {
        service.getAmmQuote.mockResolvedValue({
          amountOut: '90', fee: '1', reserveAAfter: '110', reserveBAfter: '910',
        });
      }
    }

    const response = await request(app).get('/api/amm/quote')
      .query({ amountIn: '100', direction: 'a_for_b' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      amountOut: '90',
      fee: '1',
      reserveAAfter: '110',
      reserveBAfter: '910',
    });
  });

  it('returns 400 for an invalid amount', async () => {
    config.stellar.ammContractId = StrKey.encodeContract(Buffer.alloc(32));
    const response = await request(app).get('/api/amm/quote')
      .query({ amountIn: '0', direction: 'a_for_b' });

    expect(response.status).toBe(400);
  });

  it('returns 503 when AMM_CONTRACT_ID is unset', async () => {
    config.stellar.ammContractId = '';
    const response = await request(app).get('/api/amm/pool');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('AMM_UNAVAILABLE');
  });

  it('returns pool reserves, fee and token addresses', async () => {
    config.stellar.ammContractId = StrKey.encodeContract(Buffer.alloc(32));
    for (const service of (StellarService as unknown as jest.Mock).mock.results.map(r => r.value)) {
      if (typeof service?.getAmmPool === 'function') {
        service.getAmmPool.mockResolvedValue({
          reserveA: '1000', reserveB: '2000', feeBps: '30',
          tokenA: StrKey.encodeContract(Buffer.alloc(32, 1)),
          tokenB: StrKey.encodeContract(Buffer.alloc(32, 2)),
        });
      }
    }

    const response = await request(app).get('/api/amm/pool');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      reserveA: '1000',
      reserveB: '2000',
      feeBps: '30',
      tokenA: expect.any(String),
      tokenB: expect.any(String),
    });
  });
});
