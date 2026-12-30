/**
 * Rules for the Studio deploy form. The server checks all of these again
 * (BackTestApp sdkDeployment.js); here they give the user the reason before
 * they submit.
 */
import type { DeploymentMode } from './deploymentMode';

export interface ParamSpecLike {
  type: 'integer' | 'number' | 'boolean' | 'enum';
  default: number | boolean | string;
  min?: number;
  max?: number;
  values?: string[];
  label?: string;
}

export interface PickedSymbol {
  user_symbol_id: string;
  ticker: string;
  tradable: boolean;
}

/** Platform default; admins can change it on the server. */
export const DEFAULT_MAX_SYMBOLS = 5;

export function maxSymbols(required: { min: number; max: number } | undefined, platformMax = DEFAULT_MAX_SYMBOLS): number {
  return Math.max(1, Math.min(required?.max ?? 1, platformMax));
}

export function canAddSymbol(picked: PickedSymbol[], required: { min: number; max: number } | undefined, platformMax = DEFAULT_MAX_SYMBOLS): boolean {
  return picked.length < maxSymbols(required, platformMax);
}

/** Add a symbol; the first one picked is tradable, later ones are watch-only until ticked. */
export function addSymbol(picked: PickedSymbol[], next: Omit<PickedSymbol, 'tradable'>, required?: { min: number; max: number }, platformMax = DEFAULT_MAX_SYMBOLS): PickedSymbol[] {
  if (!canAddSymbol(picked, required, platformMax)) return picked;
  if (picked.some((p) => p.user_symbol_id === next.user_symbol_id)) return picked;
  return [...picked, { ...next, tradable: picked.length === 0 }];
}

export function removeSymbol(picked: PickedSymbol[], userSymbolId: string): PickedSymbol[] {
  const rest = picked.filter((p) => p.user_symbol_id !== userSymbolId);
  if (rest.length && !rest.some((p) => p.tradable)) rest[0] = { ...rest[0], tradable: true };
  return rest;
}

export function defaultParams(specs: Record<string, ParamSpecLike> = {}): Record<string, number | boolean | string> {
  return Object.fromEntries(Object.entries(specs).map(([k, s]) => [k, s.default]));
}

/** Error text for one param value, or null when it is fine. */
export function paramError(spec: ParamSpecLike, value: unknown): string | null {
  switch (spec.type) {
    case 'boolean':
      return typeof value === 'boolean' ? null : 'Choose on or off.';
    case 'enum':
      return spec.values?.includes(String(value)) ? null : `Choose one of ${spec.values?.join(', ')}.`;
    case 'integer':
    case 'number': {
      const n = typeof value === 'number' ? value : Number(value);
      if (value === '' || !Number.isFinite(n)) return 'Enter a number.';
      if (spec.type === 'integer' && !Number.isInteger(n)) return 'Enter a whole number.';
      if (spec.min !== undefined && n < spec.min) return `At least ${spec.min}.`;
      if (spec.max !== undefined && n > spec.max) return `At most ${spec.max}.`;
      return null;
    }
    default:
      return 'Unknown setting.';
  }
}

export interface DeployCheck {
  errors: string[];
  showNoBacktestWarning: boolean;
}

export function checkDeploy({
  mode, accountId, picked, required, params, specs, hasCompletedBacktest, backtestDate,
}: {
  mode: DeploymentMode;
  accountId: string;
  picked: PickedSymbol[];
  required?: { min: number; max: number };
  params: Record<string, unknown>;
  specs: Record<string, ParamSpecLike>;
  hasCompletedBacktest: boolean;
  backtestDate?: string;
}): DeployCheck {
  const errors: string[] = [];
  if (!accountId) errors.push('Choose an account.');
  const min = required?.min ?? 1;
  if (picked.length < min) errors.push(min === 1 ? 'Add a symbol.' : `Add at least ${min} symbols.`);
  if (picked.length && !picked.some((p) => p.tradable)) errors.push('Mark at least one symbol as tradable.');
  for (const [key, spec] of Object.entries(specs)) {
    const e = paramError(spec, params[key]);
    if (e) errors.push(`${spec.label || key}: ${e}`);
  }
  if (mode === 'backtest' && !/^\d{4}-\d{2}-\d{2}$/.test(backtestDate || '')) errors.push('Choose a backtest date.');
  return { errors, showNoBacktestWarning: mode === 'live' && !hasCompletedBacktest };
}
