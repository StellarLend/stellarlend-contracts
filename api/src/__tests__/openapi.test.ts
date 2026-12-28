import request from 'supertest';
import { z } from 'zod';
import openApiDocument from '../../openapi.json';
import app from '../app';
import { lendingRequestSchema, submitRequestSchema } from '../middleware/validation';

interface ExpressLayer {
  route?: {
    path: string | string[];
    methods: Record<string, boolean>;
  };
  regexp?: RegExp;
  handle?: {
    stack?: ExpressLayer[];
  };
  name?: string;
}

interface ExpressRouter {
  stack: ExpressLayer[];
}

const routeMethods = new Set([
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
  'connect',
]);

function mountedPathFromRegexp(regexp: RegExp): string {
  const source = regexp.source;
  const suffix = '\\/?(?=\\/|$)';
  const suffixIndex = source.indexOf(suffix);

  if (!source.startsWith('^') || suffixIndex === -1) {
    throw new Error(`Unsupported Express mount path regexp: ${source}`);
  }

  return source
    .slice(1, suffixIndex)
    .replace(/\\\//g, '/')
    .replace(/\\(.)/g, '$1');
}

function openApiPath(expressPath: string): string {
  const path = expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}').replace(/\/+$/, '');
  return path || '/';
}

function collectMountedRoutes(stack: ExpressLayer[], prefix = ''): Set<string> {
  const mountedRoutes = new Set<string>();

  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const path of paths) {
        for (const [method, enabled] of Object.entries(layer.route.methods)) {
          if (enabled && routeMethods.has(method)) {
            mountedRoutes.add(`${method.toUpperCase()} ${openApiPath(`${prefix}${path}`)}`);
          }
        }
      }
      continue;
    }

    if (layer.name === 'router' && layer.handle?.stack) {
      if (!layer.regexp) {
        throw new Error('Mounted Express router is missing its mount path regexp');
      }
      const nestedRoutes = collectMountedRoutes(
        layer.handle.stack,
        `${prefix}${mountedPathFromRegexp(layer.regexp)}`
      );
      for (const route of nestedRoutes) {
        mountedRoutes.add(route);
      }
    }
  }

  return mountedRoutes;
}

function specRoutes(): Set<string> {
  const routes = new Set<string>();
  const methods = openApiDocument.paths as Record<string, Record<string, unknown>>;

  for (const [path, pathItem] of Object.entries(methods)) {
    for (const method of Object.keys(pathItem)) {
      if (routeMethods.has(method)) {
        routes.add(`${method.toUpperCase()} ${path}`);
      }
    }
  }

  return routes;
}

function generatedJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, { unrepresentable: 'any' });
  return Object.fromEntries(
    Object.entries(generated).filter(([key]) => key !== '$schema')
  );
}

describe('OpenAPI contract', () => {
  it('matches every mounted Express method and path, without extra routes', () => {
    const appRouter = (app as typeof app & { _router?: ExpressRouter })._router;
    expect(appRouter).toBeDefined();

    const mountedRoutes = collectMountedRoutes(appRouter!.stack);
    const documentedRoutes = specRoutes();

    expect([...documentedRoutes].sort()).toEqual([...mountedRoutes].sort());
  });

  it('keeps strict lending and submit request schemas in sync with Zod', () => {
    const schemas = openApiDocument.components.schemas as Record<string, unknown>;

    expect(schemas.LendingRequest).toMatchObject(generatedJsonSchema(lendingRequestSchema));
    expect(schemas.SubmitRequest).toMatchObject(generatedJsonSchema(submitRequestSchema));
  });

  it('serves the OpenAPI 3.1 document as JSON', async () => {
    const response = await request(app).get('/api/docs/openapi.json');

    expect(response.status).toBe(200);
    expect(response.body.openapi).toBe('3.1.0');
    expect(response.body).toEqual(openApiDocument);
  });
});
