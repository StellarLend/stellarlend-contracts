import request, { Response } from 'supertest';
import app from '../../app';
import { requestId } from '../requestId';

describe('request ID middleware', () => {
  it('generates an ID and echoes it on the response', async () => {
    const response = await request(app).get('/api/health');

    expect(response.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it('accepts and echoes a valid incoming ID', async () => {
    const response = await request(app)
      .get('/api/health')
      .set('X-Request-Id', 'valid-request-123');

    expect(response.headers['x-request-id']).toBe('valid-request-123');
  });

  it('replaces an overlong incoming ID', async () => {
    const response = await request(app)
      .get('/api/health')
      .set('X-Request-Id', 'a'.repeat(200));

    expect(response.headers['x-request-id']).not.toBe('a'.repeat(200));
    expect(response.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it('replaces an unsafe incoming ID', () => {
    const req = {
      header: jest.fn().mockReturnValue('unsafe\r\nid'),
    };
    const res = {
      setHeader: jest.fn(),
    };
    const next = jest.fn();

    requestId(req as never, res as never, next);

    expect(req).toHaveProperty('id');
    expect(res.setHeader).toHaveBeenCalledWith(
      'X-Request-Id',
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
    );
  });

  it('includes the same request ID in 404 and malformed JSON responses', async () => {
    const requestIdValue = 'correlation-404';
    const notFound: Response = await request(app)
      .get('/does-not-exist')
      .set('X-Request-Id', requestIdValue);
    expect(notFound.headers['x-request-id']).toBe(requestIdValue);
    expect(notFound.body.requestId).toBe(requestIdValue);

    const malformed: Response = await request(app)
      .post('/api/lending/deposit')
      .set('Content-Type', 'application/json')
      .set('X-Request-Id', requestIdValue)
      .send('{"broken":');
    expect(malformed.headers['x-request-id']).toBe(requestIdValue);
    expect(malformed.body.requestId).toBe(requestIdValue);
  });
});
