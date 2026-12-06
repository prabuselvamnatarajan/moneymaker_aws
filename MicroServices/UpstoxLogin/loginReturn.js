/**
 * Where the browser goes after an Upstox login: the Brokers page of the UI
 * (`?broker=upstox&broker_login=connected|failed&reason=`). A login tab
 * opened from the Brokers page hands the result back and closes itself.
 * BROKER_LOGIN_RETURN_URL overrides the default `/backtest-ui/`.
 */
export const DEFAULT_LOGIN_RETURN_URL = '/backtest-ui/';

export function loginReturnUrl({ ok, reason } = {}, base = process.env.BROKER_LOGIN_RETURN_URL || DEFAULT_LOGIN_RETURN_URL) {
    const params = new URLSearchParams({ broker: 'upstox', broker_login: ok ? 'connected' : 'failed' });
    if (!ok && reason) params.set('reason', String(reason).slice(0, 200));
    return `${base}${base.includes('?') ? '&' : '?'}${params.toString()}`;
}
