function sanitizeValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(sanitizeValue);
    }

    if (value && typeof value === 'object') {
        const sanitized: Record<string, unknown> = {};
        for (const [key, nestedValue] of Object.entries(value)) {
            sanitized[key] = /secret|key|password|token|hmac/i.test(key)
                ? '[REDACTED]'
                : sanitizeValue(nestedValue);
        }
        return sanitized;
    }

    return value;
}

export function sanitizeLogConfig(config: object): Record<string, unknown> {
    return sanitizeValue(config) as Record<string, unknown>;
}
