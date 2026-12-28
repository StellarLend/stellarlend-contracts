import { vi, type Mock } from 'vitest';

export interface MockAxiosInstance {
    get: Mock;
    isAxiosError: Mock;
}

/**
 * Create a minimal axios mock compatible with `BasePriceProvider` (which calls
 * both `axios.get` and `axios.isAxiosError`).
 */
export function createAxiosMock(): MockAxiosInstance {
    return {
        get: vi.fn(),
        isAxiosError: vi.fn(
            (error: unknown) =>
                Boolean(
                    error &&
                        typeof error === 'object' &&
                        'isAxiosError' in error &&
                        (error as { isAxiosError?: unknown }).isAxiosError,
                ),
        ),
    };
}

/**
 * Build a realistic axios-like HTTP error object for provider tests.
 */
export function createMockAxiosError(
    status: number,
    headers: Record<string, string> = {},
    data?: unknown,
): Error & { isAxiosError: true; response: { status: number; headers: Record<string, string>; data?: unknown } } {
    const error = new Error(`Request failed with status code ${status}`) as Error & {
        isAxiosError: true;
        response: { status: number; headers: Record<string, string>; data?: unknown };
    };
    error.isAxiosError = true;
    error.response = { status, headers, ...(data !== undefined ? { data } : {}) };
    return error;
}
