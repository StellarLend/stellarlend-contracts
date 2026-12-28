
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { AdminServer, signRequest } from '../src/services/admin-server.js';
import type { PriceValidator } from '../src/services/price-validator.js';

function makeServer(host?: string) {
    return new AdminServer({
        port: 0,
        ...(host ? { host } : {}),
        hmacSecret: 'test-admin-secret',
        validator: {} as PriceValidator,
    });
}

describe('AdminServer security', () => {
    it('binds to loopback by default', async () => {
        const server = makeServer();
        await server.start();

        const httpServer = (server as unknown as { server: { address(): AddressInfo | null } }).server;
        const address = httpServer.address();
        expect(address?.address).toBe('127.0.0.1');

        await server.stop();
    });

    it('accepts lowercase and uppercase 32-byte hex HMAC signatures', () => {
        const server = makeServer();
        const body = Buffer.from('{"bounds":{}}');
        const timestamp = Date.now();
        const lowercase = signRequest('test-admin-secret', timestamp, body);
        const verify = (server as unknown as {
            verifySignature(body: Buffer, timestampMs: number, signature: string): boolean;
        }).verifySignature;

        expect(verify.call(server, body, timestamp, lowercase)).toBe(true);
        expect(verify.call(server, body, timestamp, lowercase.toUpperCase())).toBe(true);
    });

    it('rejects malformed signatures such as zz', () => {
        const server = makeServer();
        const verify = (server as unknown as {
            verifySignature(body: Buffer, timestampMs: number, signature: string): boolean;
        }).verifySignature;
        expect(verify.call(server, Buffer.from('{}'), Date.now(), 'zz')).toBe(false);
    });

    it('rejects malformed signatures such as zz with 403', async () => {
        const server = makeServer();
        await server.start();

        const httpServer = (server as unknown as { server: { address(): AddressInfo | null } }).server;
        const address = httpServer.address();
        if (!address) throw new Error('Admin server has no bound address');

        const response = await fetch(`http://127.0.0.1:${address.port}/reload-config`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-timestamp': String(Date.now()),
                'x-signature': 'zz',
            },
            body: '{}',
        });

        expect(response.status).toBe(403);
        await server.stop();

    });

    it('covers timestamp, content-type, body, status, and stop edge cases', async () => {
        const validator = { reloadConfig: () => undefined } as unknown as PriceValidator;
        const server = new AdminServer({
            port: 0,
            hmacSecret: 'test-admin-secret',
            validator,
        });
        // Calling stop before start resolves cleanly.
        await expect(server.stop()).resolves.toBeUndefined();
        await server.start();

        const httpServer = (server as unknown as { server: { address(): AddressInfo | null } }).server;
        const address = httpServer.address();
        if (!address) throw new Error('Admin server has no bound address');
        const base = `http://127.0.0.1:${address.port}`;
        const ts = Date.now();

        expect(
            (await fetch(`${base}/reload-config`, { method: 'POST', headers: { 'content-type': 'text/plain' } })).status,
        ).toBe(415);
        expect((await fetch(`${base}/status`)).status).toBe(401);
        expect((await fetch(`${base}/status`, { headers: { 'x-timestamp': 'abc' } })).status).toBe(401);
        expect((await fetch(`${base}/status`, { headers: { 'x-timestamp': '1000' } })).status).toBe(401);
        expect(
            (await fetch(`${base}/status`, { headers: { 'x-timestamp': String(ts) } })).status,
        ).toBe(401);
        expect(
            (
                await fetch(`${base}/status`, {
                    headers: { 'x-timestamp': String(ts), 'x-signature': signRequest('test-admin-secret', ts, '') },
                })
            ).status,
        ).toBe(503);

        // Empty body, invalid JSON, non-object JSON, valid reload, and throwing reload.
        const post = (body: string, t = Date.now()) =>
            fetch(`${base}/reload-config`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-timestamp': String(t),
                    'x-signature': signRequest('test-admin-secret', t, body),
                },
                body,
            });
        expect((await post('')).status).toBe(400);
        expect((await post('{bad')).status).toBe(400);
        expect((await post('null')).status).toBe(400);
        expect((await post(JSON.stringify({ validatorConfig: { maxDeviationPercent: 5 } }))).status).toBe(200);

        validator.reloadConfig = () => {
            throw new Error('boom');
        };
        expect((await post(JSON.stringify({ validatorConfig: { maxDeviationPercent: 6 } }))).status).toBe(500);

        await server.stop();
    });
});
