import request from 'supertest';
import { Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { Server as SorobanServer } from '@stellar/stellar-sdk/rpc';

// Ensure a valid contract ID is configured before loading app/controller singletons
const TEST_CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
process.env.CONTRACT_ID = TEST_CONTRACT_ID;
process.env.LENDING_CONTRACT_ID = TEST_CONTRACT_ID;
process.env.POSITION_CACHE_TTL_MS = '0';

import app from '../app';
import { config } from '../config';

function buildPositionSummaryV2ScVal(params: {
  collateral: bigint;
  debt: bigint;
  health_factor: bigint;
  price_stale: boolean;
}): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('collateral'),
      val: nativeToScVal(params.collateral, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('debt'),
      val: nativeToScVal(params.debt, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('health_factor'),
      val: nativeToScVal(params.health_factor, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('price_stale'),
      val: xdr.ScVal.scvBool(params.price_stale),
    }),
  ]);
}

function makeSuccessSimulation(retval: xdr.ScVal) {
  return {
    id: 'sim-1',
    latestLedger: 12345,
    events: [],
    transactionData: {} as any,
    minResourceFee: '100',
    result: {
      auth: [],
      retval,
    },
  } as any;
}

describe('GET /api/lending/position/:address', () => {
  let simulateSpy: jest.SpyInstance;

  beforeEach(() => {
    config.cache.positionTtlMs = 0;
    simulateSpy = jest.spyOn(SorobanServer.prototype, 'simulateTransaction');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns i128 fields as decimal strings and priceStale for a valid address', async () => {
    const userAddress = Keypair.random().publicKey();
    const summaryScVal = buildPositionSummaryV2ScVal({
      collateral: 100000000000000000000n,
      debt: 50000000000000000000n,
      health_factor: 15000n,
      price_stale: false,
    });
    const debtWithInterestScVal = nativeToScVal(51234567890000000000n, { type: 'i128' });

    simulateSpy
      .mockResolvedValueOnce(makeSuccessSimulation(summaryScVal))
      .mockResolvedValueOnce(makeSuccessSimulation(debtWithInterestScVal));

    const res = await request(app).get(`/api/lending/position/${userAddress}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      userAddress,
      collateral: '100000000000000000000',
      debt: '50000000000000000000',
      debtWithInterest: '51234567890000000000',
      healthFactor: '15000',
      priceStale: false,
    });
    expect(simulateSpy).toHaveBeenCalledTimes(2);
  });

  it('passes through priceStale: true from PositionSummaryV2', async () => {
    const userAddress = Keypair.random().publicKey();
    const summaryScVal = buildPositionSummaryV2ScVal({
      collateral: 25000000n,
      debt: 10000000n,
      health_factor: 0n,
      price_stale: true,
    });
    const debtWithInterestScVal = nativeToScVal(10500000n, { type: 'i128' });

    simulateSpy
      .mockResolvedValueOnce(makeSuccessSimulation(summaryScVal))
      .mockResolvedValueOnce(makeSuccessSimulation(debtWithInterestScVal));

    const res = await request(app).get(`/api/lending/position/${userAddress}`);

    expect(res.status).toBe(200);
    expect(res.body.priceStale).toBe(true);
    expect(res.body.healthFactor).toBe('0');
    expect(res.body.debtWithInterest).toBe('10500000');
  });

  it('returns 400 for an invalid Stellar address', async () => {
    const res = await request(app).get('/api/lending/position/not-a-valid-stellar-address');

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(simulateSpy).not.toHaveBeenCalled();
  });

  it('returns 503 with a non-sensitive message on RPC rejection', async () => {
    const userAddress = Keypair.random().publicKey();
    simulateSpy.mockRejectedValue(new Error('ECONNREFUSED https://internal-rpc.secret:8000'));

    const res = await request(app).get(`/api/lending/position/${userAddress}`);

    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('Unable to simulate contract view');
    expect(res.body.error).not.toContain('internal-rpc.secret');
  });

  it('returns 503 when Soroban simulation returns an error response', async () => {
    const userAddress = Keypair.random().publicKey();
    simulateSpy.mockResolvedValue({
      id: 'sim-err',
      latestLedger: 12345,
      error: 'HostError: Error(Contract, #42) internal trap',
    } as any);

    const res = await request(app).get(`/api/lending/position/${userAddress}`);

    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('Unable to simulate contract view');
    expect(res.body.error).not.toContain('HostError');
  });

  it('caches position responses in memory when positionTtlMs > 0', async () => {
    config.cache.positionTtlMs = 5000;
    const userAddress = Keypair.random().publicKey();
    const summaryScVal = buildPositionSummaryV2ScVal({
      collateral: 500n,
      debt: 100n,
      health_factor: 20000n,
      price_stale: false,
    });
    const debtWithInterestScVal = nativeToScVal(105n, { type: 'i128' });

    simulateSpy
      .mockResolvedValueOnce(makeSuccessSimulation(summaryScVal))
      .mockResolvedValueOnce(makeSuccessSimulation(debtWithInterestScVal));

    const first = await request(app).get(`/api/lending/position/${userAddress}`);
    const second = await request(app).get(`/api/lending/position/${userAddress}`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(simulateSpy).toHaveBeenCalledTimes(2);
  });
});
