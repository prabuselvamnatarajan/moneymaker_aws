import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildFundsAndMarginUrl } from '../dependency.js';

describe('Funds lookup stays on the cluster network', () => {
    it('TC-PO-132: calls the internal funds service, not the public reverse proxy', () => {
        const url = buildFundsAndMarginUrl('u1');
        assert.equal(url, 'http://get-funds-and-margin/?userId=u1');
        assert.doesNotMatch(url, /reverse-proxy|fundsandmargin/);
    });

    it('TC-PO-133: escapes the user id so it cannot add query parameters', () => {
        const url = buildFundsAndMarginUrl('u1&userId=u2', 'http://funds:80/');
        assert.equal(url, 'http://funds:80/?userId=u1%26userId%3Du2');
    });
});
