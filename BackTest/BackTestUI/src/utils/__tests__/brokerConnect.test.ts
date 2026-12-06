import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  redirectUrlFor,
  normalizeFieldValue,
  fieldFormatError,
  missingRequiredFields,
  credentialsPayload,
  authStatusOf,
  loginReminderText,
  formatCash,
} from '../brokerConnect';

const kiteFields = [
  { key: 'api_key', label: 'API key', secret: false, required: true, pattern: '^[a-z0-9]{6,64}$', pattern_hint: 'lower-case letters and digits' },
  { key: 'api_secret', label: 'API secret', secret: true, required: true },
];
const totpField = { key: 'totp_secret', label: 'TOTP secret', secret: true, required: false, pattern: '^[A-Z2-7]{16,}=*$', pattern_hint: 'base32' };

describe('Connect Broker wizard helpers', () => {
  it('TC-UI-BRK-001: redirect URL joins origin and path; Groww has none', () => {
    assert.equal(redirectUrlFor('/backtestapp/api/brokers/kite/callback', 'https://app.example.com/'), 'https://app.example.com/backtestapp/api/brokers/kite/callback');
    assert.equal(redirectUrlFor(null, 'https://app.example.com'), null);
  });

  it('TC-UI-BRK-002: field checks normalise TOTP secrets and flag placeholders and bad keys', () => {
    assert.equal(normalizeFieldValue('totp_secret', ' abcd efgh ijkl mnop '), 'ABCDEFGHIJKLMNOP');
    assert.equal(fieldFormatError(totpField, 'abcd efgh ijkl mnop'), null);
    assert.match(fieldFormatError(totpField, '123456') || '', /base32/);
    assert.match(fieldFormatError(kiteFields[1], 'dummy_secret') || '', /placeholder/);
    assert.ok(fieldFormatError(kiteFields[0], 'Has Spaces'));
    assert.equal(fieldFormatError(kiteFields[0], ''), null);
  });

  it('TC-UI-BRK-003: a saved secret counts as filled; blanks are not sent so it is kept', () => {
    assert.deepEqual(missingRequiredFields(kiteFields, { api_key: 'abc123' }), ['API secret']);
    assert.deepEqual(missingRequiredFields(kiteFields, { api_key: 'abc123' }, ['api_secret']), []);
    assert.deepEqual(credentialsPayload(kiteFields, { api_key: ' abc123 ', api_secret: '' }), { api_key: 'abc123' });
  });

  it('TC-UI-BRK-004: broker badge reads the session state, never a token', () => {
    assert.equal(authStatusOf({ is_internal: true }), 'authorized');
    assert.equal(authStatusOf({ external_broker_id: 'zerodha', session: { state: 'missing' }, connected: true }), 'disconnected');
    assert.equal(authStatusOf({ external_broker_id: 'groww', session: { state: 'expiring' } }), 'authorized');
    assert.equal(authStatusOf({ external_broker_id: 'upstox', token_status: 'expired' }), 'expired');
    assert.equal(authStatusOf({ external_broker_id: 'zerodha', session: { state: 'unknown' }, connected: true }), 'authorized');
  });

  it('TC-UI-BRK-005: the reminder names brokers that need a login and stays quiet otherwise', () => {
    assert.equal(loginReminderText([{ name: 'Kite', state: 'valid', needs_login: false }]), null);
    assert.equal(loginReminderText([{ name: 'Kite', state: 'missing', needs_login: true }]), 'Kite needs a login today. LIVE orders through it will be refused until then.');
    assert.match(loginReminderText([
      { name: 'A', state: 'missing', needs_login: true },
      { name: 'B', state: 'expired', needs_login: true },
      { name: 'C', state: 'missing', needs_login: true },
    ]) || '', /^A, B and 1 more need a login today/);
  });

  it('TC-UI-BRK-006: cash is shown in rupees, or "not reported"', () => {
    assert.equal(formatCash(null), 'not reported');
    assert.match(formatCash(12500.5), /^₹12,500\.5$/);
  });
});
