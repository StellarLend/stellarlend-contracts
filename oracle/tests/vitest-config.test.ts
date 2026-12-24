import { describe, expect, it } from 'vitest';

import { buildOracleVitestConfig } from '../vitest.config.js';

function buildWithReporters(reporter: string[]) {
    const { coverage } = buildOracleVitestConfig().test;
    return buildOracleVitestConfig({ coverage: { ...coverage, reporter } });
}

describe('buildOracleVitestConfig coverage reporters', () => {
    it('defaults to text, html and lcov', () => {
        expect(buildOracleVitestConfig().test.coverage.reporter).toEqual(['text', 'html', 'lcov']);
    });

    it('accepts every allow-listed reporter', () => {
        const reporters = [
            'text',
            'html',
            'lcov',
            'json',
            'json-summary',
            'cobertura',
            'text-summary',
        ];

        expect(buildWithReporters(reporters).test.coverage.reporter).toEqual(reporters);
    });

    it.each([[['lcovc']], [['text', 'lcovc']]])('rejects unknown reporters in %j', (reporters) => {
        expect(() => buildWithReporters(reporters)).toThrow(
            /coverage\.reporter contains unknown reporter "lcovc"; allowed: text, html, lcov/,
        );
    });
});
