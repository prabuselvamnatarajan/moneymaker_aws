import { BASE_URL, getHeaders } from '../../api';
import type { TemplateInfo } from '../../utils/studioSource';

export interface Diagnostic {
  region: string | null;
  line?: number;
  column?: number;
  sourceLine?: number;
  rule: string;
  message: string;
  hint?: string;
}

export interface ParamSpec {
  type: 'integer' | 'number' | 'boolean' | 'enum';
  default: number | boolean | string;
  min?: number;
  max?: number;
  values?: string[];
  label?: string;
}

export interface Requirements {
  timeframes: string[];
  warmup: Record<string, number>;
  ticks: boolean;
  symbols: { min: number; max: number };
  params: Record<string, ParamSpec>;
}

export interface ValidationResult {
  ok: boolean;
  errors: Diagnostic[];
  requirements?: Requirements | null;
  validated_at?: string;
}

export interface StudioStrategy {
  _id: string;
  strategy_name: string;
  strategy_description?: string;
  kind: 'sdk' | 'builtin';
  visibility: 'PRIVATE' | 'PUBLIC';
  share_source: boolean;
  latest_version: number;
  is_owner: boolean;
  can_read_source: boolean;
  user_id: string;
  created_at?: string;
}

export interface StrategyVersionInfo {
  _id: string;
  version: number;
  requirements: Requirements;
  release_note: string;
  published_at: string;
}

export interface VersionStats {
  version_id: string;
  version: number;
  active_deployments: number;
  owner_backtests_completed: number;
  has_completed_backtest: boolean;
}

export interface ExploreItem extends StudioStrategy {
  author_name: string;
  is_builtin?: boolean;
  latest: { version_id: string; version: number; requirements: Requirements; release_note: string; published_at: string };
  active_deployments: number;
  owner_backtest: null | { total_trades: number; total_pnl: number; win_rate: string; wins: number; losses: number; backtest_date: string | null };
}

export interface RuntimeInfo {
  deployment_id: string;
  status: string;
  failure_reason: string | null;
  failure_message: string | null;
  version: number | null;
  symbols: { symbol: string; tradable: boolean }[];
  params: Record<string, unknown>;
  logs: { at?: number; level: 'info' | 'warn' | 'error'; message: string; data?: unknown }[];
}

/** An API error that keeps the server's details (for example compile errors on publish). */
export class StudioApiError extends Error {
  status: number;
  details: { errors?: Diagnostic[] } | undefined;
  constructor(message: string, status: number, details?: { errors?: Diagnostic[] }) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: getHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) window.dispatchEvent(new Event('auth-unauthorized'));
  if (!res.ok) throw new StudioApiError(data.message || `Request failed (${res.status})`, res.status, data.details);
  return data as T;
}

const id = (v: string) => encodeURIComponent(v);

export const studioApi = {
  template: () => call<{ data: TemplateInfo }>('GET', '/strategies/sdk/template').then((r) => r.data),
  mine: () => call<{ items: StudioStrategy[] }>('GET', '/strategies?scope=mine&limit=100').then((r) => r.items.filter((s) => s.kind === 'sdk')),
  explore: (search = '') => call<{ data: ExploreItem[] }>('GET', `/strategies/explore?search=${encodeURIComponent(search)}`).then((r) => r.data),
  get: (strategyId: string) => call<{ data: StudioStrategy }>('GET', `/strategies/${id(strategyId)}`).then((r) => r.data),
  create: (body: { strategy_name: string; strategy_description: string; visibility: 'PRIVATE' | 'PUBLIC'; share_source: boolean }) =>
    call<{ data: StudioStrategy }>('POST', '/strategies', { ...body, kind: 'sdk' }).then((r) => r.data),
  update: (strategyId: string, body: Partial<Pick<StudioStrategy, 'strategy_name' | 'strategy_description' | 'visibility' | 'share_source'>>) =>
    call<{ data: StudioStrategy }>('PATCH', `/strategies/${id(strategyId)}`, body).then((r) => r.data),
  remove: (strategyId: string) => call<unknown>('DELETE', `/strategies/${id(strategyId)}`),
  draft: (strategyId: string) => call<{ data: { regions: Record<string, string>; last_validation: ValidationResult | null; latest_version: number; updated_at: string } }>('GET', `/strategies/${id(strategyId)}/draft`).then((r) => r.data),
  saveDraft: (strategyId: string, regions: Record<string, string>) => call<{ data: { updated_at: string } }>('PUT', `/strategies/${id(strategyId)}/draft`, { regions }).then((r) => r.data),
  validate: (strategyId: string, regions?: Record<string, string>) => call<{ data: ValidationResult }>('POST', `/strategies/${id(strategyId)}/validate`, regions ? { regions } : {}).then((r) => r.data),
  publish: (strategyId: string, releaseNote: string) => call<{ data: StrategyVersionInfo }>('POST', `/strategies/${id(strategyId)}/versions`, { release_note: releaseNote }).then((r) => r.data),
  versions: (strategyId: string) => call<{ data: StrategyVersionInfo[] }>('GET', `/strategies/${id(strategyId)}/versions`).then((r) => r.data),
  versionStats: (strategyId: string) => call<{ data: VersionStats[] }>('GET', `/strategies/${id(strategyId)}/versions/stats`).then((r) => r.data),
  versionSource: (strategyId: string, version: number) => call<{ data: StrategyVersionInfo & { regions: Record<string, string> } }>('GET', `/strategies/${id(strategyId)}/versions/${version}/source`).then((r) => r.data),
  deploy: (body: Record<string, unknown>) => call<{ data: { _id: string } }>('POST', '/deployments', body).then((r) => r.data),
  runtime: (deploymentId: string) => call<{ data: RuntimeInfo }>('GET', `/deployments/${id(deploymentId)}/runtime`).then((r) => r.data),
};
