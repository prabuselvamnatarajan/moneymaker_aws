import { createHash } from 'node:crypto';

/**
 * Short broker reference derived from client_order_id. It goes to the broker in
 * the order's free-text reference field (Upstox `tag`, later Kite `tag` and Groww
 * `order_reference_id`), so an order whose outcome is unknown can be found in the
 * broker's order book. 16 base32 characters (80 bits of SHA-256): fits Kite's
 * 20-character tag and Groww's 8 to 20 alphanumeric reference.
 */
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const BROKER_REF_LENGTH = 16;

export function brokerRefFor(clientOrderId) {
    const id = typeof clientOrderId === 'string' ? clientOrderId.trim() : '';
    if (!id) {
        throw new Error('client_order_id is required to build a broker reference');
    }
    const digest = createHash('sha256').update(id).digest();
    let bits = 0;
    let value = 0;
    let out = '';
    for (const byte of digest) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5 && out.length < BROKER_REF_LENGTH) {
            out += BASE32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
        if (out.length >= BROKER_REF_LENGTH) break;
        value &= (1 << bits) - 1;
    }
    return out;
}
