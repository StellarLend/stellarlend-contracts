import fs from 'fs';
import path from 'path';
import axios from 'axios';
import {
  Account,
  Address,
  BASE_FEE,
  contract,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { Server as SorobanServer } from '@stellar/stellar-sdk/rpc';
import { LENDING_METHODS, LendingOperation, StellarService } from '../stellar.service';

jest.mock('axios');

const mockedAxios = axios as jest.Mocked<typeof axios>;

const VALID_USER_ADDRESS = 'GBLXVKWHD4QAPFLHMJDXSVB6GFUDLTC46VY42OWHC3TPRN2I6NNV3ZSJ';
const VALID_ASSET_ADDRESS = 'GD5TFY4DYYF43CQN3UMZUPBBXBLWK3WYAM5PIOMKOVRHBTZF7J7VGHP4';
const VALID_CONTRACT_ID = 'CBQ4OAIKSIQS4XHACA4KH4TKQAZX4WLEARB5HWZRZPXAKMLLRRZTWI5R';
const SPEC_FIXTURE_PATH = path.resolve(
  __dirname,
  '../../__tests__/fixtures/lending-spec.json'
);

const OPERATIONS: Array<{
  operation: LendingOperation;
  builder:
    | 'buildDepositTransaction'
    | 'buildBorrowTransaction'
    | 'buildRepayTransaction'
    | 'buildWithdrawTransaction';
}> = [
  { operation: 'deposit', builder: 'buildDepositTransaction' },
  { operation: 'borrow', builder: 'buildBorrowTransaction' },
  { operation: 'repay', builder: 'buildRepayTransaction' },
  { operation: 'withdraw', builder: 'buildWithdrawTransaction' },
];

function decodeInvoke(xdrString: string) {
  const tx = TransactionBuilder.fromXDR(xdrString, Networks.TESTNET) as Transaction;
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  return op.func.invokeContract();
}

describe('Lending contract ABI', () => {
  let service: StellarService;
  let prepareSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockedAxios.get.mockResolvedValue({
      data: { id: VALID_USER_ADDRESS, sequence: '1' },
    });
    prepareSpy = jest
      .spyOn(SorobanServer.prototype, 'prepareTransaction')
      .mockImplementation(async (tx: unknown) => tx as any);
    service = new StellarService('https://rpc.example.com', VALID_CONTRACT_ID);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('LENDING_METHODS mapping table', () => {
    it('maps every operation to single-asset and multi-asset entrypoints', () => {
      expect(LENDING_METHODS).toEqual({
        deposit: ['deposit', 'deposit_collateral_asset'],
        borrow: ['borrow', 'borrow_asset'],
        repay: ['repay', 'repay_asset'],
        withdraw: ['withdraw', 'withdraw_asset'],
      });
    });
  });

  describe.each(OPERATIONS)('$builder', ({ operation, builder }) => {
    it.each([false, true])(
      'builds %s asset call with the expected entrypoint, args and amount',
      async (withAsset) => {
        const assetAddress = withAsset ? VALID_ASSET_ADDRESS : undefined;
        const amount = '123456789';

        const prepared = await (service[builder] as any)(
          VALID_USER_ADDRESS,
          assetAddress,
          amount
        );

        expect(prepareSpy).toHaveBeenCalledTimes(1);
        const fn = decodeInvoke(prepared.xdr);
        const expectedName = withAsset
          ? LENDING_METHODS[operation][1]
          : LENDING_METHODS[operation][0];
        const args = fn.args();

        expect(fn.functionName().toString()).toBe(expectedName);
        expect(args).toHaveLength(withAsset ? 3 : 2);
        expect(Address.fromScAddress(args[0].address()).toString()).toBe(VALID_USER_ADDRESS);
        if (withAsset) {
          expect(Address.fromScAddress(args[1].address()).toString()).toBe(
            VALID_ASSET_ADDRESS
          );
        }
        const amountArg = args[args.length - 1].i128();
        const decodedAmount =
          (BigInt(amountArg.hi().toString()) << 64n) + BigInt(amountArg.lo().toString());
        expect(decodedAmount).toBe(BigInt(amount));
      }
    );

    it('rejects a non-positive amount before contacting the network', async () => {
      await expect(
        (service[builder] as any)(VALID_USER_ADDRESS, undefined, '0')
      ).rejects.toThrow(`Failed to build ${operation} transaction`);
      expect(mockedAxios.get).not.toHaveBeenCalled();
      expect(prepareSpy).not.toHaveBeenCalled();
    });
  });

  describe('contract spec conformance', () => {
    const entries = JSON.parse(fs.readFileSync(SPEC_FIXTURE_PATH, 'utf8')) as string[];
    const spec = new contract.Spec(entries);
    const functions = new Map<string, number>(
      spec.funcs().map((fn) => [fn.name().toString(), fn.inputs().length])
    );

    it('loads the committed lending contract spec fixture', () => {
      expect(functions.size).toBeGreaterThan(0);
    });

    it.each(
      OPERATIONS.flatMap(({ operation }) => [
        { operation, kind: 'single', method: LENDING_METHODS[operation][0], arity: 2 },
        { operation, kind: 'multi', method: LENDING_METHODS[operation][1], arity: 3 },
      ])
    )(
      '$kind-asset $operation uses $method with $arity inputs and exists in the contract spec',
      ({ method, arity }) => {
        expect(functions.has(method)).toBe(true);
        expect(functions.get(method)).toBe(arity);
      }
    );

    it('spec fixture is not silently stale (a renamed method is absent)', () => {
      expect(functions.has('deposit_collateral')).toBe(false);
    });
  });

  it('builds a valid classic-shaped transaction that prepareTransaction receives', async () => {
    // Sanity check on the mocked prepare pass-through above.
    const prepared = await service.buildDepositTransaction(
      VALID_USER_ADDRESS,
      undefined,
      '10'
    );
    const tx = TransactionBuilder.fromXDR(prepared.xdr, Networks.TESTNET);
    expect(tx.sequence).toBe('2');
    expect(tx.fee).toBe(BASE_FEE);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.stringContaining(`/accounts/${VALID_USER_ADDRESS}`)
    );
    expect(Account).toBeDefined();
    expect(Address).toBeDefined();
  });
});
