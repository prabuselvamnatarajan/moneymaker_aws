import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Only known services may place orders. Each caller sends its name and its
 * own token:
 *   X-Service-Name: strategies
 *   X-Service-Token: <secret>
 * PLACEORDER_CALLER_TOKENS lists the accepted callers as
 * "name:token,name:token". With no callers configured every request is
 * refused, so a missing secret never opens the service.
 */
export const SERVICE_NAME_HEADER = 'x-service-name';
export const SERVICE_TOKEN_HEADER = 'x-service-token';

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MIN_TOKEN_LENGTH = 16;

function digest(value) {
    return createHash('sha256').update(String(value)).digest();
}

export function parseCallerTokens(raw) {
    const callers = new Map();
    for (const entry of String(raw || '').split(',')) {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        const sep = trimmed.indexOf(':');
        const name = sep > 0 ? trimmed.slice(0, sep).trim() : '';
        const token = sep > 0 ? trimmed.slice(sep + 1).trim() : '';
        if (!NAME_RE.test(name)) {
            throw new Error(`PLACEORDER_CALLER_TOKENS: invalid caller name ${JSON.stringify(name)}`);
        }
        if (token.length < MIN_TOKEN_LENGTH) {
            throw new Error(`PLACEORDER_CALLER_TOKENS: token for ${name} must be at least ${MIN_TOKEN_LENGTH} characters`);
        }
        callers.set(name, digest(token));
    }
    return callers;
}

function headerOf(headers, name) {
    const value = headers?.[name];
    return Array.isArray(value) ? value[0] : value;
}

/**
 * Returns a checker for incoming request headers:
 *   { ok: true, caller } or { ok: false, status, message }.
 */
export function createCallerAuth({ tokens = process.env.PLACEORDER_CALLER_TOKENS } = {}) {
    const callers = parseCallerTokens(tokens);
    return function authenticateCaller(headers) {
        if (callers.size === 0) {
            return { ok: false, status: 503, message: 'Order service has no authorised callers configured' };
        }
        const name = String(headerOf(headers, SERVICE_NAME_HEADER) || '').trim();
        const token = headerOf(headers, SERVICE_TOKEN_HEADER);
        const expected = callers.get(name);
        // Compare digests so the check takes the same time whatever was sent.
        const presented = digest(token ?? '');
        const ok = Boolean(expected) && typeof token === 'string' && timingSafeEqual(presented, expected);
        if (!ok) {
            return { ok: false, status: 401, message: 'Unauthorised: a valid service name and token are required' };
        }
        return { ok: true, caller: name };
    };
}
