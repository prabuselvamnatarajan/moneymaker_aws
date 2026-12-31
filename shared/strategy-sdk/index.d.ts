// @moneymaker/strategy-sdk 1.0.0
//
// The only module a user strategy may import. Everything a strategy can do
// goes through `ctx`. There is no network, file system, clock or randomness:
// the platform feeds events in time order and carries orders out after the
// callback returns, so a backtest gives the same result every run.

export declare const SDK_VERSION: '1.0.0';

/** Candle timeframes the platform builds. */
export type Timeframe = '1m' | '3m' | '5m' | '15m' | '30m' | '1h' | '1d';

export type Mode = 'LIVE' | 'PAPER' | 'BACKTEST';

/** Orders are MARKET only. SELL only closes or reduces a long position. */
export type Side = 'BUY' | 'SELL';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface Candle {
  /** Candle open time, epoch milliseconds. */
  readonly ts: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly oi?: number;
}

export interface Tick {
  readonly symbol: string;
  /** Exchange time, epoch milliseconds. */
  readonly ts: number;
  readonly ltp: number;
  readonly volume?: number;
}

export interface CandleEvent {
  readonly symbol: string;
  readonly timeframe: Timeframe;
  readonly candle: Candle;
}

export interface SymbolInfo {
  readonly symbol: string;
  /** Orders are accepted only for tradable symbols. */
  readonly tradable: boolean;
}

export interface Position {
  readonly symbol: string;
  readonly quantity: number;
  readonly avgPrice: number;
}

export interface OrderRequest {
  readonly symbol: string;
  readonly side: Side;
  /** Whole number of shares or contracts, at least 1. */
  readonly quantity: number;
  /** Free text shown on the trade, up to 40 characters. */
  readonly tag?: string;
}

export type OrderStatus = 'PLACED' | 'FILLED' | 'PARTIALLY_FILLED' | 'REJECTED' | 'CANCELLED';

export interface OrderUpdate {
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: Side;
  readonly status: OrderStatus;
  readonly quantity: number;
  readonly filledQuantity: number;
  readonly avgPrice?: number;
  readonly reason?: string;
  readonly tag?: string;
}

/** Closed candles loaded before the first live event, per symbol and timeframe. */
export interface History {
  candles(symbol: string, timeframe: Timeframe): readonly Candle[];
}

export interface Ctx {
  /** Time of the event being handled, epoch milliseconds. Use this instead of a clock. */
  readonly now: number;
  readonly mode: Mode;
  /** Parameter values chosen for this deployment. */
  readonly params: Readonly<Record<string, number | boolean | string>>;
  readonly symbols: readonly SymbolInfo[];
  /** Saved between events and restarts. Keep it small (limit set by the platform). */
  state: { [key: string]: JsonValue };
  /** Most recent closed candles, oldest first, at most `count` (default 100). */
  candles(symbol: string, timeframe: Timeframe, count?: number): readonly Candle[];
  /** Open position for a symbol, or null. */
  position(symbol: string): Position | null;
  /** Cash available to this deployment. */
  cash(): number;
  /** Queue a MARKET order. Returns its client order id. The outcome arrives in onOrderUpdate. */
  placeOrder(order: OrderRequest): string;
  /** Queue a SELL for the whole open position. Returns null if there is none. */
  exitPosition(symbol: string, tag?: string): string | null;
  /** Write a line to this deployment's log, shown in the runtime panel. */
  log(message: string, data?: JsonValue): void;
}

export type ParamSpec =
  | { readonly type: 'integer' | 'number'; readonly default: number; readonly min?: number; readonly max?: number; readonly label?: string }
  | { readonly type: 'boolean'; readonly default: boolean; readonly label?: string }
  | { readonly type: 'enum'; readonly values: readonly string[]; readonly default: string; readonly label?: string };

export interface Requirements {
  /** Timeframes the strategy needs. Each deployment symbol receives all of them. */
  readonly timeframes: readonly Timeframe[];
  /** Closed candles to load per timeframe before the first event. */
  readonly warmup?: Readonly<Partial<Record<Timeframe, number>>>;
  /** Call onTick for every tick. Off unless set to true. */
  readonly ticks?: boolean;
  /** How many symbols a deployment of this strategy may watch. */
  readonly symbols?: { readonly min: number; readonly max: number };
  readonly params?: Readonly<Record<string, ParamSpec>>;
}

export interface StrategyDefinition {
  readonly requirements: Requirements;
  onInit(ctx: Ctx, history: History): void;
  onCandleClose(ctx: Ctx, event: CandleEvent): void;
  onTick(ctx: Ctx, tick: Tick): void;
  onOrderUpdate(ctx: Ctx, update: OrderUpdate): void;
}

export declare function defineStrategy(definition: StrategyDefinition): StrategyDefinition;

/** Indicator helpers. Inputs are oldest first; outputs line up with the input and hold NaN until enough data. */
export declare const indicators: {
  sma(values: readonly number[], period: number): number[];
  ema(values: readonly number[], period: number): number[];
  rsi(values: readonly number[], period: number): number[];
  atr(candles: readonly Candle[], period: number): number[];
  highest(values: readonly number[], period: number): number[];
  lowest(values: readonly number[], period: number): number[];
  /** Indexes of swing highs: a high above the `left` highs before it and the `right` highs after it. */
  swingHighs(candles: readonly Candle[], left: number, right: number): number[];
  swingLows(candles: readonly Candle[], left: number, right: number): number[];
  closes(candles: readonly Candle[]): number[];
};
