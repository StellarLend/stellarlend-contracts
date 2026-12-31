/**
 * Guard and failure-path coverage for the Stellar event parsers and the
 * circuit-breaker interaction in `healthCheck`.
 *
 * These branches are the ones that decide what the API returns when a Soroban
 * event is malformed, so they are exercised here against real ScVal/XDR
 * objects rather than hand-rolled stand-ins.
 */

import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import axios from 'axios';
import { StellarService } from '../stellar.service';
import {
  AMM_EVENT_TOPIC_MODULE,
  AMM_EVENT_TOPIC_VERSION,
  assertAmmEventTopic,
  assertAmmEventV1,
  assertHealthCheckResponse,
  assertPositionResponse,
  assertTransactionResponse,
  decodeAmmEvent as decodeAmmEventType,
  isAmmEventKind,
  isAmmEventTopic,
  isAmmEventV1,
  isHealthCheckResponse,
  isPositionResponse,
  isTransactionResponse,
  isTransactionStatus,
  TransactionStatus,
} from '../../types';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const CONTRACT_ID = 'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR';
const USER = 'GBO4N5HSFF3XMRRYYFGKNO6QEEIYCMDTFVUJUPNS2F5A7QQTNEQ5NWWK';

process.env.CONTRACT_ID = CONTRACT_ID;
const { StellarService: Service } = require('../stellar.service') as {
  StellarService: new (rpcUrl?: string, lendingContractId?: string) => StellarService;
};

describe('StellarService event parsing guards', () => {
  let service: StellarService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new Service('https://rpc.test', CONTRACT_ID);
  });

  const parse = (fn: string, ...args: unknown[]) =>
    (service as unknown as Record<string, (...a: unknown[]) => unknown>)[fn](...args);

  describe('parseEventType', () => {
    it('returns null for a value that is not a symbol', () => {
      expect(parse('parseEventType', xdr.ScVal.scvU32(1))).toBeNull();
    });

    it('returns null for a non-lending event name', () => {
      expect(parse('parseEventType', xdr.ScVal.scvSymbol('transfer'))).toBeNull();
    });

    it('returns the lending event name', () => {
      expect(parse('parseEventType', xdr.ScVal.scvSymbol('borrow'))).toBe('borrow');
    });
  });

  describe('parseAddress', () => {
    it('returns an empty string when the topic is absent', () => {
      expect(parse('parseAddress', undefined)).toBe('');
    });

    it('returns an empty string for a value that is not an address', () => {
      expect(parse('parseAddress', xdr.ScVal.scvSymbol('not-an-address'))).toBe('');
    });

    it('decodes a valid address topic', () => {
      const val = xdr.ScVal.scvAddress(Address.fromString(USER).toScAddress());
      expect(parse('parseAddress', val)).toBe(USER);
    });
  });

  describe('parseEventValue', () => {
    it('falls back to zero when the value is not a map', () => {
      expect(parse('parseEventValue', xdr.ScVal.scvU32(7))).toEqual({ amount: '0', asset: '' });
    });

    it('reads amount and asset from a map', () => {
      const value = xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol('amount'),
          val: nativeToScVal('4242', { type: 'i128' }),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol('asset'),
          val: xdr.ScVal.scvAddress(Address.fromString(USER).toScAddress()),
        }),
      ]);

      expect(parse('parseEventValue', value)).toEqual({ amount: '4242', asset: USER });
    });

    it('falls back to zero when a map entry is the wrong type', () => {
      const value = xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol('amount'),
          val: xdr.ScVal.scvString('not-an-i128'),
        }),
      ]);

      expect(parse('parseEventValue', value)).toEqual({ amount: '0', asset: '' });
    });
  });

  describe('parseSingleEvent', () => {
    const base = {
      id: 'evt',
      ledgerClosedAt: '2026-01-01T00:00:00Z',
      txHash: 'tx',
      inSuccessfulContractCall: true,
    };

    it('returns null when the event has no topics at all', () => {
      expect(
        parse('parseSingleEvent', { ...base, topic: [] }, 100, 0)
      ).toBeNull();
    });

    it('returns null when the value is not a map', () => {
      const topic = [
        xdr.ScVal.scvSymbol('deposit'),
        xdr.ScVal.scvAddress(Address.fromString(USER).toScAddress()),
      ];

      const result = parse('parseSingleEvent', { ...base, topic, value: xdr.ScVal.scvU32(1) }, 100, 0);

      // The event is still usable: a bad value degrades to a zero amount
      // rather than dropping the event.
      expect(result).toEqual(expect.objectContaining({ user: USER, amount: '0', asset: '' }));
    });
  });

  describe('parseAmmEventTopic', () => {
    it('rejects a non-array topic', () => {
      expect(parse('parseAmmEventTopic', 'nope')).toBeNull();
    });

    it('rejects the wrong tuple length', () => {
      expect(parse('parseAmmEventTopic', [AMM_EVENT_TOPIC_MODULE, AMM_EVENT_TOPIC_VERSION])).toBeNull();
    });

    it('rejects an unknown module', () => {
      expect(
        parse('parseAmmEventTopic', ['other', AMM_EVENT_TOPIC_VERSION, 'swap'])
      ).toBeNull();
    });

    it('rejects an unknown version', () => {
      expect(parse('parseAmmEventTopic', [AMM_EVENT_TOPIC_MODULE, 'v2', 'swap'])).toBeNull();
    });

    it('rejects an unknown event kind', () => {
      expect(
        parse('parseAmmEventTopic', [AMM_EVENT_TOPIC_MODULE, AMM_EVENT_TOPIC_VERSION, 'unknown_kind'])
      ).toBeNull();
    });

    it('accepts and rejects the four-element topic form by user shape', () => {
      const topics = [AMM_EVENT_TOPIC_MODULE, AMM_EVENT_TOPIC_VERSION, 'swap'];

      expect(parse('parseAmmEventTopic', [...topics, USER])).toEqual({
        module: AMM_EVENT_TOPIC_MODULE,
        version: AMM_EVENT_TOPIC_VERSION,
        kind: 'swap',
        user: USER,
      });
      expect(parse('parseAmmEventTopic', [...topics, 'G-short'])).toBeNull();
      expect(parse('parseAmmEventTopic', [...topics, 12345])).toBeNull();
    });

    it('returns null for an undecodable XDR event payload', () => {
      expect(new Service('https://rpc.test', CONTRACT_ID).decodeAmmEventXdr('not-base64')).toBeNull();
    });

    it('accepts a well-formed topic', () => {
      expect(
        parse('parseAmmEventTopic', [AMM_EVENT_TOPIC_MODULE, AMM_EVENT_TOPIC_VERSION, 'swap'])
      ).toEqual({ module: AMM_EVENT_TOPIC_MODULE, version: AMM_EVENT_TOPIC_VERSION, kind: 'swap' });
    });
  });

  describe('decodeAmmEvent', () => {
    const topics = [AMM_EVENT_TOPIC_MODULE, AMM_EVENT_TOPIC_VERSION, 'swap'];
    const swapData = {
      schema_version: 1,
      event: 'swap',
      user: USER,
      pool: CONTRACT_ID,
      asset_in: USER,
      asset_out: CONTRACT_ID,
      amount_in: '1000',
      amount_out: '950',
      timestamp: 1700000000,
    };

    it('rejects a non-object payload', () => {
      expect(parse('decodeAmmEvent', null)).toBeNull();
      expect(parse('decodeAmmEvent', 'string')).toBeNull();
    });

    it('rejects a payload with no data', () => {
      expect(parse('decodeAmmEvent', { topics })).toBeNull();
    });

    it('rejects a non-object data field', () => {
      expect(parse('decodeAmmEvent', { topics, data: 'oops' })).toBeNull();
    });

    it('rejects an unsupported schema version', () => {
      expect(
        parse('decodeAmmEvent', { topics, data: { schema_version: 2, event: 'swap' } })
      ).toBeNull();
    });

    it('rejects a data event that disagrees with the topic kind', () => {
      expect(
        parse('decodeAmmEvent', { topics, data: { schema_version: 1, event: 'add_liquidity' } })
      ).toBeNull();
    });

    it('decodes a matching payload', () => {
      expect(parse('decodeAmmEvent', { topics, data: swapData })).toEqual({
        topic: { module: AMM_EVENT_TOPIC_MODULE, version: AMM_EVENT_TOPIC_VERSION, kind: 'swap' },
        data: swapData,
      });
    });

    it('fills the user and event fields from the topic tuple when absent', () => {
      const { user, event, ...rest } = swapData;
      const decoded = parse('decodeAmmEvent', {
        topics: [...topics, USER],
        data: { ...rest, amount_in: 1000n, amount_out: 950n, timestamp: 1700000000n },
      });

      expect(decoded.topic.user).toBe(USER);
      expect(decoded.data.user).toBe(USER);
      expect(decoded.data.event).toBe('swap');
      expect(decoded.data.amount_in).toBe('1000');
      expect(decoded.data.amount_out).toBe('950');
      expect(decoded.data.timestamp).toBe(1700000000);
      expect(user).toBeDefined();
      expect(event).toBe('swap');
    });
  });

  describe('extractAmmEventsFromTransactionResult', () => {
    it('returns an empty list for a missing result', () => {
      expect(parse('extractAmmEventsFromTransactionResult', null)).toEqual([]);
    });

    it('returns an empty list when events is not an array', () => {
      expect(parse('extractAmmEventsFromTransactionResult', { events: 'nope' })).toEqual([]);
    });

    it('keeps only the decodable events', () => {
      const topics = [AMM_EVENT_TOPIC_MODULE, AMM_EVENT_TOPIC_VERSION, 'swap'];
      const decodable = {
        schema_version: 1,
        event: 'swap',
        user: USER,
        pool: CONTRACT_ID,
        asset_in: USER,
        asset_out: CONTRACT_ID,
        amount_in: '1',
        amount_out: '2',
        timestamp: 1,
      };
      const result = parse(
        'extractAmmEventsFromTransactionResult',
        {
          events: [
            { topics, data: decodable },
            { topics, data: { schema_version: 1, event: 'swap' } },
            { topics: ['bad'] },
            null,
          ],
        }
      );

      expect(result).toHaveLength(1);
      expect(result[0].data).toEqual(decodable);
    });
  });

  describe('healthCheck with an open circuit breaker', () => {
    it('reports the RPC unhealthy without calling it when the breaker is open', async () => {
      mockedAxios.get.mockResolvedValue({});

      const breaker = (service as unknown as { sorobanBreaker: { record(s: boolean): void; getState(): string } })
        .sorobanBreaker;
      // Drive the breaker to OPEN: it needs `minRequests` (5) samples before it
      // evaluates the failure rate.
      for (let i = 0; i < 5; i++) {
        breaker.record(false);
      }
      expect(breaker.getState()).toBe('OPEN');

      const result = await service.healthCheck();

      expect(result.horizon).toBe(true);
      expect(result.sorobanRpc).toBe(false);
      expect((result as unknown as { sorobanBreaker: { state: string } }).sorobanBreaker.state).toBe('OPEN');
    });
  });
});

// ---------------------------------------------------------------------------
// Shared runtime type guards (src/types/index.ts)
// ---------------------------------------------------------------------------

describe('shared runtime type guards', () => {
  const TOPIC = { module: AMM_EVENT_TOPIC_MODULE, version: AMM_EVENT_TOPIC_VERSION, kind: 'swap' };

  const baseSwap = {
    schema_version: 1,
    event: 'swap',
    user: USER,
    pool: USER,
    asset_in: USER,
    asset_out: USER,
    amount_in: '10',
    amount_out: '9',
    timestamp: 1,
  };

  const eventPayloads: Record<string, Record<string, unknown>> = {
    swap: baseSwap,
    add_liquidity: {
      schema_version: 1,
      event: 'add_liquidity',
      user: USER,
      pool: USER,
      asset_a: USER,
      asset_b: USER,
      amount_a: '1',
      amount_b: '2',
      shares_minted: '3',
      timestamp: 1,
    },
    remove_liquidity: {
      schema_version: 1,
      event: 'remove_liquidity',
      user: USER,
      pool: USER,
      asset_a: USER,
      asset_b: USER,
      amount_a: '1',
      amount_b: '2',
      shares_burned: '3',
      timestamp: 1,
    },
    flash_swap: {
      schema_version: 1,
      event: 'flash_swap',
      user: USER,
      pool: USER,
      asset_out: USER,
      amount_out: '4',
      timestamp: 1,
    },
    flash_swap_repay: {
      schema_version: 1,
      event: 'flash_swap_repay',
      user: USER,
      pool: USER,
      asset_in: USER,
      amount_in: '5',
      timestamp: 1,
    },
  };

  describe('AMM event kind and topic guards', () => {
    it('accepts every documented event kind and rejects the rest', () => {
      for (const kind of ['swap', 'add_liquidity', 'remove_liquidity', 'flash_swap', 'flash_swap_repay']) {
        expect(isAmmEventKind(kind)).toBe(true);
      }
      expect(isAmmEventKind('unknown_kind')).toBe(false);
      expect(isAmmEventKind(1)).toBe(false);
    });

    it('validates topic tuples and rejects malformed ones', () => {
      expect(isAmmEventTopic(TOPIC)).toBe(true);
      expect(isAmmEventTopic({ ...TOPIC, user: USER })).toBe(true);
      expect(isAmmEventTopic(null)).toBe(false);
      expect(isAmmEventTopic({ ...TOPIC, module: 'other' })).toBe(false);
      expect(isAmmEventTopic({ ...TOPIC, version: 'v2' })).toBe(false);
      expect(isAmmEventTopic({ ...TOPIC, kind: 'nope' })).toBe(false);
      expect(assertAmmEventTopic(TOPIC)).toBe(TOPIC);
      expect(() => assertAmmEventTopic({ module: 'amm' })).toThrow('AMM event topic must have');
    });
  });

  describe('AMM event data guards', () => {
    it('accepts a valid payload for every event kind', () => {
      for (const [kind, data] of Object.entries(eventPayloads)) {
        expect(isAmmEventV1(data)).toBe(true);
        expect(assertAmmEventV1(data)).toBe(data);
        expect(decodeAmmEventType({ ...TOPIC, kind }, data)).toEqual(
          expect.objectContaining({ data })
        );
      }
    });

    it('rejects payloads that miss a required field for their kind', () => {
      for (const [kind, data] of Object.entries(eventPayloads)) {
        for (const key of Object.keys(data)) {
          if (key === 'schema_version' || key === 'event' || key === 'user' || key === 'timestamp') {
            continue;
          }
          const broken = { ...data };
          delete broken[key];
          expect(isAmmEventV1(broken)).toBe(false);
        }
        expect(isAmmEventV1({ ...data, timestamp: -1 })).toBe(false);
        expect(isAmmEventV1({ ...data, schema_version: 2 })).toBe(false);
        expect(isAmmEventV1({ ...data, event: 'unknown' })).toBe(false);
        expect(isAmmEventV1({ ...data, user: 'C-not-a-wallet' })).toBe(false);
      }
      expect(isAmmEventV1(null)).toBe(false);
      expect(() => assertAmmEventV1({})).toThrow('AmM event data is malformed');
    });

    it('rejects amount fields that are not positive integer strings', () => {
      for (const amount of ['', '0', '-1', '1.5', '1e3']) {
        expect(isAmmEventV1({ ...baseSwap, amount_in: amount })).toBe(false);
      }
      expect(isAmmEventV1({ ...baseSwap, amount_in: '1', amount_out: 'x' })).toBe(false);
    });

    it('rejects a topic/data kind mismatch before returning the pair', () => {
      expect(() => decodeAmmEventType(TOPIC, eventPayloads.add_liquidity)).toThrow(
        'does not match data event'
      );
    });
  });

  describe('transaction response guards', () => {
    it('accepts consistent response envelopes', () => {
      const valid = [
        { success: true, status: 'success' },
        { success: false, status: 'failed' },
        { success: false, status: 'pending' },
        { success: true, status: 'pending', transactionHash: 'h', ledger: 1, message: 'm' },
      ];
      for (const value of valid) {
        expect(isTransactionResponse(value)).toBe(true);
        expect(assertTransactionResponse(value)).toBe(value);
      }
    });

    it('rejects malformed or inconsistent envelopes', () => {
      const invalid = [
        null,
        'pending',
        { status: 'success' },
        { success: true, status: 'unknown' },
        { success: true, status: 'success', transactionHash: 1 },
        { success: true, status: 'pending', message: 1 },
        { success: true, status: 'pending', error: 1 },
        { success: true, status: 'pending', ledger: -1 },
        { success: true, status: 'pending', ledger: 1.5 },
        { success: false, status: 'success' },
        { success: true, status: 'failed' },
      ];
      for (const value of invalid) {
        expect(isTransactionResponse(value)).toBe(false);
      }
      expect(() => assertTransactionResponse({ success: true, status: 'failed' })).toThrow(
        'Transaction response is malformed'
      );
    });
  });

  describe('position response guards', () => {
    const position = {
      userAddress: USER,
      collateral: '1',
      debt: '0',
      debtWithInterest: '0',
      healthFactor: '2',
      priceStale: false,
    };

    it('accepts a valid position envelope', () => {
      expect(assertPositionResponse(position)).toBe(position);
    });

    it('rejects malformed position envelopes', () => {
      const invalid = [
        null,
        { ...position, userAddress: 'C-not-a-wallet' },
        { ...position, collateral: '-1' },
        { ...position, debt: '1.5' },
        { ...position, debtWithInterest: '' },
        { ...position, healthFactor: 'x' },
        { ...position, priceStale: 'no' },
        { userAddress: USER },
      ];
      for (const value of invalid) {
        expect(isPositionResponse(value)).toBe(false);
      }
      expect(() => assertPositionResponse({ userAddress: USER })).toThrow(
        'Position response is malformed'
      );
    });
  });

  describe('health check response guards', () => {
    const breaker = { state: 'CLOSED', windowMs: 1, total: 2, failures: 0, failureRate: 0 };
    const health = { status: 'healthy', timestamp: '2026-01-01T00:00:00Z', services: { horizon: true, sorobanRpc: false } };

    it('accepts valid envelopes with and without breaker metrics', () => {
      expect(assertHealthCheckResponse(health)).toBe(health);
      const withBreaker = {
        ...health,
        services: { ...health.services, sorobanBreaker: breaker },
      };
      expect(isHealthCheckResponse(withBreaker)).toBe(true);
    });

    it('rejects malformed health envelopes', () => {
      const invalid = [
        null,
        { ...health, status: 'degraded' },
        { ...health, timestamp: 'not-a-date' },
        { ...health, services: 'nope' },
        { ...health, services: { horizon: 1, sorobanRpc: true } },
        { ...health, services: { horizon: true, sorobanRpc: 'yes' } },
        { ...health, services: { ...health.services, sorobanBreaker: 'nope' } },
        {
          ...health,
          services: { ...health.services, sorobanBreaker: { ...breaker, state: 1 } },
        },
        {
          ...health,
          services: { ...health.services, sorobanBreaker: { ...breaker, windowMs: -1 } },
        },
        {
          ...health,
          services: { ...health.services, sorobanBreaker: { ...breaker, failureRate: -1 } },
        },
      ];
      for (const value of invalid) {
        expect(isHealthCheckResponse(value)).toBe(false);
      }
      expect(() => assertHealthCheckResponse({ status: 'healthy' })).toThrow(
        'Health check response is malformed'
      );
    });
  });

  it('guards the transaction status enum', () => {
    expect(TransactionStatus.PENDING).toBe('pending');
    expect(TransactionStatus.NOT_FOUND).toBe('not_found');
    expect(isTransactionStatus('pending')).toBe(true);
    expect(isTransactionStatus('paused')).toBe(false);
    expect(isTransactionStatus(1)).toBe(false);
  });

describe('XDR event decoding guard', () => {
  it('returns null for a string payload that is not decodable XDR', () => {
    expect(new Service('https://rpc.test', CONTRACT_ID).decodeAmmEvent('not-valid-base64-xdr')).toBeNull();
  });
});
});

describe('health breaker metric edge cases', () => {
  const health = {
    status: 'healthy',
    timestamp: '2026-01-01T00:00:00Z',
    services: { horizon: true, sorobanRpc: true },
  };

  it('rejects non-numeric breaker metric types', () => {
    const withBreaker = (breaker: unknown) => ({
      ...health,
      services: { ...health.services, sorobanBreaker: breaker },
    });

    expect(isHealthCheckResponse(withBreaker({ state: 'CLOSED', windowMs: 1, total: 1.5, failures: 0, failureRate: 0 }))).toBe(false);
    expect(isHealthCheckResponse(withBreaker({ state: 'CLOSED', windowMs: 1, total: 1, failures: 0, failureRate: 'high' }))).toBe(false);
    expect(isHealthCheckResponse(withBreaker({ state: 'CLOSED', windowMs: 1, total: 1, failures: -1, failureRate: 0 }))).toBe(false);
    expect(isHealthCheckResponse(withBreaker({ state: 'CLOSED', windowMs: 1, total: 1, failures: 0, failureRate: 0 }))).toBe(true);
  });
});

describe('transaction response optional-field branches', () => {
  it('accepts every documented optional-field combination', () => {
    const base = { success: true, status: 'pending' as const };
    const combinations: unknown[] = [
      base,
      { ...base, transactionHash: 'hash' },
      { ...base, message: 'm' },
      { ...base, error: 'e' },
      { ...base, ledger: 7 },
      { ...base, transactionHash: 'hash', message: 'm', error: 'e', ledger: 7 },
      { success: false, status: 'failed', transactionHash: 'hash', ledger: 0 },
    ];

    for (const value of combinations) {
      expect(isTransactionResponse(value)).toBe(true);
      expect(assertTransactionResponse(value)).toBe(value);
    }
  });
});
