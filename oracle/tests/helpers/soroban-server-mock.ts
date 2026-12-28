import { Account, xdr } from '@stellar/stellar-sdk';
import { vi, type Mock } from 'vitest';
import type { SorobanRpcServerLike } from '../../src/services/soroban-adapter.js';

export interface MockSorobanServer extends SorobanRpcServerLike {
    getAccount: Mock;
    prepareTransaction: Mock;
    sendTransaction: Mock;
    getTransaction: Mock;
    simulateTransaction: Mock;
}

/**
 * Create a happy-path mock implementation of `SorobanRpcServerLike`.
 * Override individual methods per test to exercise failure paths.
 */
export function createMockSorobanServer(defaultTxHash = 'mock-tx-hash-123456'): MockSorobanServer {
    return {
        getAccount: vi.fn().mockImplementation(async (address: string) => new Account(address, '10')),
        prepareTransaction: vi.fn().mockImplementation(async (tx) => tx),
        sendTransaction: vi.fn().mockResolvedValue({
            status: 'PENDING',
            hash: defaultTxHash,
        }),
        getTransaction: vi.fn().mockResolvedValue({
            status: 'SUCCESS',
        }),
        simulateTransaction: vi.fn().mockResolvedValue({
            result: { retval: xdr.ScVal.scvVoid() },
        }),
    };
}

/**
 * Reset all mock methods on a `MockSorobanServer` back to their happy-path defaults.
 */
export function resetMockSorobanServer(
    server: MockSorobanServer,
    defaultTxHash = 'mock-tx-hash-123456',
): void {
    server.getAccount.mockReset().mockImplementation(async (address: string) => new Account(address, '10'));
    server.prepareTransaction.mockReset().mockImplementation(async (tx) => tx);
    server.sendTransaction.mockReset().mockResolvedValue({
        status: 'PENDING',
        hash: defaultTxHash,
    });
    server.getTransaction.mockReset().mockResolvedValue({
        status: 'SUCCESS',
    });
    server.simulateTransaction.mockReset().mockResolvedValue({
        result: { retval: xdr.ScVal.scvVoid() },
    });
}
