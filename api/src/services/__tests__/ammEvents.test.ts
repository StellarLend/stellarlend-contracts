import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { StellarService } from '../stellar.service';
import {
  AMM_EVENT_TOPIC_MODULE,
  AMM_EVENT_TOPIC_VERSION,
} from '../../types';

const TEST_USER = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
const TEST_POOL = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
const TEST_TOKEN_A = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4';
const TEST_TOKEN_B = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M';

function buildSorobanContractEventXdr(
  kind: string,
  user: string,
  fields: Record<string, xdr.ScVal>
): string {
  const topics = [
    nativeToScVal(AMM_EVENT_TOPIC_MODULE, { type: 'symbol' }),
    nativeToScVal(AMM_EVENT_TOPIC_VERSION, { type: 'symbol' }),
    nativeToScVal(kind, { type: 'symbol' }),
    Address.fromString(user).toScVal(),
  ];

  const entries = Object.keys(fields)
    .sort()
    .map(
      (k) =>
        new xdr.ScMapEntry({
          key: nativeToScVal(k, { type: 'symbol' }),
          val: fields[k],
        })
    );

  const event = new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: Address.fromString(TEST_POOL).toScAddress().contractId(),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({
        topics,
        data: xdr.ScVal.scvMap(entries),
      })
    ),
  });

  return event.toXDR('base64');
}

describe('StellarService AMM v1 XDR event decoding', () => {
  const service = new StellarService();

  it('decodes a real Soroban XDR swap event with #[topic] user', () => {
    const xdrBase64 = buildSorobanContractEventXdr('swap', TEST_USER, {
      schema_version: nativeToScVal(1, { type: 'u32' }),
      event: nativeToScVal('swap', { type: 'symbol' }),
      pool: Address.fromString(TEST_POOL).toScVal(),
      asset_in: Address.fromString(TEST_TOKEN_A).toScVal(),
      amount_in: nativeToScVal(1000n, { type: 'i128' }),
      asset_out: Address.fromString(TEST_TOKEN_B).toScVal(),
      amount_out: nativeToScVal(1974n, { type: 'i128' }),
      timestamp: nativeToScVal(1700000000n, { type: 'u64' }),
    });

    const decoded = service.decodeAmmEvent(xdrBase64);
    expect(decoded).toEqual({
      topic: {
        module: 'amm',
        version: 'v1',
        kind: 'swap',
        user: TEST_USER,
      },
      data: {
        schema_version: 1,
        event: 'swap',
        user: TEST_USER,
        pool: TEST_POOL,
        asset_in: TEST_TOKEN_A,
        amount_in: '1000',
        asset_out: TEST_TOKEN_B,
        amount_out: '1974',
        timestamp: 1700000000,
      },
    });
  });

  it('decodes a real Soroban XDR add_liquidity event', () => {
    const xdrBase64 = buildSorobanContractEventXdr('add_liquidity', TEST_USER, {
      schema_version: nativeToScVal(1, { type: 'u32' }),
      event: nativeToScVal('add_liquidity', { type: 'symbol' }),
      pool: Address.fromString(TEST_POOL).toScVal(),
      asset_a: Address.fromString(TEST_TOKEN_A).toScVal(),
      amount_a: nativeToScVal(10000n, { type: 'i128' }),
      asset_b: Address.fromString(TEST_TOKEN_B).toScVal(),
      amount_b: nativeToScVal(20000n, { type: 'i128' }),
      shares_minted: nativeToScVal(14142n, { type: 'i128' }),
      timestamp: nativeToScVal(1700000000n, { type: 'u64' }),
    });

    const decoded = service.decodeAmmEventXdr(xdrBase64);
    expect(decoded).not.toBeNull();
    expect(decoded?.topic).toEqual({
      module: 'amm',
      version: 'v1',
      kind: 'add_liquidity',
      user: TEST_USER,
    });
    expect(decoded?.data).toMatchObject({
      schema_version: 1,
      event: 'add_liquidity',
      user: TEST_USER,
      pool: TEST_POOL,
      amount_a: '10000',
      amount_b: '20000',
      shares_minted: '14142',
      timestamp: 1700000000,
    });
  });

  it('decodes a real Soroban XDR remove_liquidity event', () => {
    const xdrBase64 = buildSorobanContractEventXdr('remove_liquidity', TEST_USER, {
      schema_version: nativeToScVal(1, { type: 'u32' }),
      event: nativeToScVal('remove_liquidity', { type: 'symbol' }),
      pool: Address.fromString(TEST_POOL).toScVal(),
      asset_a: Address.fromString(TEST_TOKEN_A).toScVal(),
      amount_a: nativeToScVal(5000n, { type: 'i128' }),
      asset_b: Address.fromString(TEST_TOKEN_B).toScVal(),
      amount_b: nativeToScVal(10000n, { type: 'i128' }),
      shares_burned: nativeToScVal(7071n, { type: 'i128' }),
      timestamp: nativeToScVal(1700000000n, { type: 'u64' }),
    });

    const decoded = service.decodeAmmEventXdr(xdrBase64);
    expect(decoded?.topic.kind).toBe('remove_liquidity');
    expect(decoded?.data).toMatchObject({
      schema_version: 1,
      event: 'remove_liquidity',
      user: TEST_USER,
      shares_burned: '7071',
    });
  });

  it('decodes real Soroban XDR flash_swap and flash_swap_repay events', () => {
    const flashXdr = buildSorobanContractEventXdr('flash_swap', TEST_USER, {
      schema_version: nativeToScVal(1, { type: 'u32' }),
      event: nativeToScVal('flash_swap', { type: 'symbol' }),
      pool: Address.fromString(TEST_POOL).toScVal(),
      asset_out: Address.fromString(TEST_TOKEN_B).toScVal(),
      amount_out: nativeToScVal(10000n, { type: 'i128' }),
      timestamp: nativeToScVal(1700000000n, { type: 'u64' }),
    });

    const repayXdr = buildSorobanContractEventXdr('flash_swap_repay', TEST_USER, {
      schema_version: nativeToScVal(1, { type: 'u32' }),
      event: nativeToScVal('flash_swap_repay', { type: 'symbol' }),
      pool: Address.fromString(TEST_POOL).toScVal(),
      asset_in: Address.fromString(TEST_TOKEN_A).toScVal(),
      amount_in: nativeToScVal(5264n, { type: 'i128' }),
      timestamp: nativeToScVal(1700000000n, { type: 'u64' }),
    });

    const decodedFlash = service.decodeAmmEventXdr(flashXdr);
    expect(decodedFlash?.topic).toEqual({
      module: 'amm',
      version: 'v1',
      kind: 'flash_swap',
      user: TEST_USER,
    });
    expect(decodedFlash?.data).toMatchObject({
      schema_version: 1,
      event: 'flash_swap',
      user: TEST_USER,
      asset_out: TEST_TOKEN_B,
      amount_out: '10000',
    });

    const decodedRepay = service.decodeAmmEventXdr(repayXdr);
    expect(decodedRepay?.topic).toEqual({
      module: 'amm',
      version: 'v1',
      kind: 'flash_swap_repay',
      user: TEST_USER,
    });
    expect(decodedRepay?.data).toMatchObject({
      schema_version: 1,
      event: 'flash_swap_repay',
      user: TEST_USER,
      asset_in: TEST_TOKEN_A,
      amount_in: '5264',
    });
  });

  it('returns null for invalid base64 XDR', () => {
    expect(service.decodeAmmEventXdr('not-valid-xdr!!!')).toBeNull();
  });
});
