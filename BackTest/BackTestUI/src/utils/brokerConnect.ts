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

/** Reads and clears the ?broker_login= result Kite's callback sends the browser back with. */
export function takeBrokerLoginResult(): { broker: string; ok: boolean; reason?: string } | null {
  const params = new URLSearchParams(window.location.search);
  const status = params.get('broker_login');
  if (!status) return null;
  const result = { broker: params.get('broker') || 'broker', ok: status === 'connected', reason: params.get('reason') || undefined };
  ['broker_login', 'broker', 'reason'].forEach((k) => params.delete(k));
  const query = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  return result;
}
