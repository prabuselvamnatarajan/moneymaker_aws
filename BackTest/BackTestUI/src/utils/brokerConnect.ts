import { getDefaultUpstoxCredentialRows } from './upstoxOAuth';

export type CredentialRow = { key: string; value: string; isSecret?: boolean };

/** Brokers whose daily session is created from the Brokers page (Kite login or Groww token). */
export const DAILY_SESSION_BROKERS = ['zerodha', 'groww'] as const;

/** Path Kite must redirect to after login; register it as the redirect URL of the Kite Connect app. */
export const KITE_CALLBACK_PATH = '/backtestapp/api/brokers/kite/callback';

export function getKiteRedirectUrl(): string {
  return `${window.location.origin}${KITE_CALLBACK_PATH}`;
}

/** Credential fields each platform needs, pre-filled where we know the value. */
export function getDefaultCredentialRows(platform: string): CredentialRow[] {
  switch (platform) {
    case 'upstox':
      return getDefaultUpstoxCredentialRows();
    case 'zerodha':
      return [
        { key: 'api_key', value: '', isSecret: false },
        { key: 'api_secret', value: '', isSecret: true },
      ];
    case 'groww':
      return [
        { key: 'api_key', value: '', isSecret: true },
        { key: 'totp_secret', value: '', isSecret: true },
      ];
    default:
      return [
        { key: 'client_id', value: '', isSecret: false },
        { key: 'client_secret', value: '', isSecret: true },
      ];
  }
}

export type BrokerLoginResult = { broker: string; ok: boolean; reason?: string };

/** postMessage type a login tab uses to hand its result to the tab that opened it. */
export const BROKER_LOGIN_MESSAGE = 'cobra:broker-login';

/** The ?broker_login= result the Kite callback and the Upstox login send the browser back with. */
export function readBrokerLoginResult(search: string): BrokerLoginResult | null {
  const params = new URLSearchParams(search);
  const status = params.get('broker_login');
  if (!status) return null;
  return { broker: params.get('broker') || 'broker', ok: status === 'connected', reason: params.get('reason') || undefined };
}

/** Text shown on the Brokers page for a login result. */
export function brokerLoginResultText(result: BrokerLoginResult): string {
  const name = result.broker.charAt(0).toUpperCase() + result.broker.slice(1);
  if (result.ok) return `${name} is connected for today.`;
  return `${name} login failed${result.reason ? `: ${result.reason}` : ''}`;
}

/** A login message from another tab of this app, or null for anything else. */
export function brokerLoginFromMessage(data: unknown): BrokerLoginResult | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d.type !== BROKER_LOGIN_MESSAGE || typeof d.broker !== 'string' || typeof d.ok !== 'boolean') return null;
  return { broker: d.broker, ok: d.ok, reason: typeof d.reason === 'string' ? d.reason : undefined };
}

/**
 * In a login tab opened from the Brokers page: give the result to the opener
 * and close this tab. Returns true when the tab is closing. Without an opener
 * (Kite logs in within the same tab) the app opens on the Brokers page instead.
 */
export function handOffBrokerLoginToOpener(): boolean {
  const result = readBrokerLoginResult(window.location.search);
  if (!result) return false;
  try {
    const opener = window.opener as Window | null;
    if (!opener || opener.closed || opener === window) return false;
    opener.postMessage({ type: BROKER_LOGIN_MESSAGE, ...result }, window.location.origin);
    window.close();
    return true;
  } catch {
    return false;
  }
}

/** Reads and clears the login result from the address bar. */
export function takeBrokerLoginResult(): BrokerLoginResult | null {
  const result = readBrokerLoginResult(window.location.search);
  if (!result) return null;
  const params = new URLSearchParams(window.location.search);
  ['broker_login', 'broker', 'reason'].forEach((k) => params.delete(k));
  const query = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  return result;
}

// ─── Connect Broker wizard helpers (pure, unit tested) ──────────────────────

type SetupField = { key: string; label: string; secret: boolean; required: boolean; pattern?: string; pattern_hint?: string };
type BrokerLike = {
  is_internal?: boolean;
  external_broker_id?: string;
  token_status?: string;
  connected?: boolean;
  session?: { state: string };
};
type StatusLike = { name: string; state: string; needs_login: boolean };

/** Full redirect URL for a platform's app, or null when it needs none (Groww). */
export function redirectUrlFor(redirectPath: string | null, origin: string): string | null {
  return redirectPath ? `${origin.replace(/\/$/, '')}${redirectPath}` : null;
}

/** TOTP secrets are pasted with spaces and in lower case from some apps. */
export function normalizeFieldValue(key: string, value: string): string {
  const trimmed = value.trim();
  return key === 'totp_secret' ? trimmed.replace(/\s+/g, '').toUpperCase() : trimmed;
}

/** Message to show under a field, or null when the value is fine (or blank). */
export function fieldFormatError(field: SetupField, value: string): string | null {
  const v = normalizeFieldValue(field.key, value);
  if (!v) return null;
  if (/^dummy/i.test(v)) return `${field.label} looks like a placeholder; paste the real value`;
  if (field.pattern && !new RegExp(field.pattern).test(v)) return `Should be ${field.pattern_hint || 'in the broker format'}`;
  return null;
}

/** Labels of required fields still empty; a secret already saved on the server counts as filled. */
export function missingRequiredFields(fields: SetupField[], values: Record<string, string>, secretsSet: string[] = []): string[] {
  return fields
    .filter((f) => f.required && !normalizeFieldValue(f.key, values[f.key] || '') && !(f.secret && secretsSet.includes(f.key)))
    .map((f) => f.label);
}

/** Credentials to send: blanks dropped so saved secrets stay as they are. */
export function credentialsPayload(fields: SetupField[], values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    const v = normalizeFieldValue(f.key, values[f.key] || '');
    if (v) out[f.key] = v;
  }
  return out;
}

/** Badge state for a broker card; tokens never reach the browser, so this reads the server's flags. */
export function authStatusOf(broker: BrokerLike): 'authorized' | 'expired' | 'disconnected' {
  if (broker.is_internal) return 'authorized';
  const state = broker.session?.state || broker.token_status;
  if (state === 'valid' || state === 'expiring') return 'authorized';
  if (state === 'expired') return 'expired';
  if (state === 'missing') return 'disconnected';
  return broker.connected ? 'authorized' : 'disconnected';
}

/** One line for the reminder banner, or null when nothing needs a login. */
export function loginReminderText(items: StatusLike[]): string | null {
  const due = items.filter((i) => i.needs_login);
  if (due.length === 0) return null;
  const names = due.map((i) => i.name);
  const list = names.length <= 2 ? names.join(' and ') : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
  const verb = due.length === 1 ? 'needs' : 'need';
  return `${list} ${verb} a login today. LIVE orders through ${due.length === 1 ? 'it' : 'them'} will be refused until then.`;
}

/** Rupees for the connection test result. */
export function formatCash(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'not reported';
  return `₹${value.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}
