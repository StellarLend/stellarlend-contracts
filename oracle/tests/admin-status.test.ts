import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminServer, signRequest } from '../src/services/admin-server.js';
import type { OracleServiceStatus } from '../src/index.js';
import type { PriceValidator } from '../src/services/price-validator.js';

const hmacSecret = 'test-admin-hmac-secret';

function makeStatus(lastUpdateTimestamp: number): OracleServiceStatus {
    return {
        isRunning: true,
        isUpdating: false,
        network: 'testnet',
        contractId: 'test-contract',
        updateIntervalMs: 1_000,
        providers: [{
            name: 'coingecko',
            enabled: true,
            priority: 1,
            weight: 1,
            apiKey: 'provider-api-secret',
            baseUrl: 'https://example.test',
            rateLimit: { maxRequests: 1, windowMs: 1_000 },
        }],
        lastUpdateTimestamp,
    };
}

describe('AdminServer health and status endpoints', () => {
    let server: AdminServer;
    let baseUrl: string;
    let status: OracleServiceStatus;

    beforeEach(async () => {
        status = makeStatus(Date.now());
        server = new AdminServer({
            port: 0,
            host: '127.0.0.1',
            hmacSecret,
            validator: {} as PriceValidator,
            statusProvider: () => status,
        });
        await server.start();
        const httpServer = (server as unknown as { server: { address(): AddressInfo | null } }).server;
        const address = httpServer.address();
        if (!address) throw new Error('Admin server has no bound address');
        baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterEach(async () => {
        vi.useRealTimers();
        await server.stop();
    });

    it('returns an empty 200 response when the last update is fresh', async () => {
        const response = await fetch(`${baseUrl}/health`);

        expect(response.status).toBe(200);
        expect(await response.text()).toBe('');
    });

    it('returns 503 when the last update is stale', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(10_000);
        status = makeStatus(7_999);

        const response = await fetch(`${baseUrl}/health`);

        expect(response.status).toBe(503);
        expect(await response.text()).toBe('');
    });

    it('requires an HMAC signature for status', async () => {
        const response = await fetch(`${baseUrl}/status`);

        expect(response.status).toBe(401);
    });

    it('returns sanitized status for a valid timestamp-bound signature and rejects replays', async () => {
        const timestamp = Date.now();
        const signature = signRequest(hmacSecret, timestamp, '');
        const headers = { 'x-timestamp': String(timestamp), 'x-signature': signature };

        const response = await fetch(`${baseUrl}/status`, { headers });
        const body = await response.text();
        const parsed = JSON.parse(body);

        expect(response.status).toBe(200);
        expect(parsed.providers[0].apiKey).toBe('[REDACTED]');
        expect(body).not.toContain('provider-api-secret');
        expect(body).not.toContain('adminSecretKey');
        expect(body).not.toContain('adminHmacSecret');

        const replay = await fetch(`${baseUrl}/status`, { headers });
        expect(replay.status).toBe(409);
    });

    it('enforces the request body size limit on status requests', async () => {
        const timestamp = Date.now();
        const oversizedBody = 'x'.repeat(64 * 1024 + 1);
        const statusCode = await new Promise<number>((resolve, reject) => {
            const request = http.request(`${baseUrl}/status`, {
                method: 'GET',
                headers: {
                    'x-timestamp': String(timestamp),
                    'x-signature': signRequest(hmacSecret, timestamp, oversizedBody),
                    'content-length': String(Buffer.byteLength(oversizedBody)),
                },
            }, response => {
                response.resume();
                response.on('end', () => resolve(response.statusCode ?? 0));
            });
            request.on('error', reject);
            request.write(oversizedBody);
            request.end();
        });

        expect(statusCode).toBe(413);
    });

    it('returns 404 for unknown paths', async () => {
        const response = await fetch(`${baseUrl}/unknown`);

        expect(response.status).toBe(404);
    });
});
