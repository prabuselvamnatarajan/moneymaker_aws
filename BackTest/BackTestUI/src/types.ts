/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface Account {
  id: string;
  name: string;
  broker: string;
  balance: number;
  margin: number;
  initialBalance: number;
  pnl: number;
  currency: string;
  status: 'connected' | 'disconnected';
  commissionType?: 'PERCENTAGE' | 'FLAT';
  commissionRate?: number;
  brokerObj?: Broker;
  accountType?: 'LIVE' | 'PAPER' | 'SIMULATION';
  brokerId?: string;
  description?: string;
  isActive?: boolean;
}

export interface Strategy {
  id: string;
  name: string;
  mode: 'live' | 'paper' | 'backtest';
  status: 'active' | 'paused' | 'stopped';
  pnl: number;
  totalTrades: number;
  winRate: number; // e.g., 64.5 for 64.5%
  lastDeployTime: string;
  openPositions: number;
  symbols: string[]; // Tickers associated with this strategy
  description: string;
  accountId?: string;
  backtestDate?: string;
  backtestSpeed?: number;
  useFullAmount?: boolean;
  lotSize?: number | null;
  noOfLots?: number;
  timeframe?: string;
  symbolControl?: SymbolControlConfig;
  /** Set for Strategy Studio deployments: the pinned published version. */
  strategyVersionId?: string;
  /** FAILED and other raw statuses the three-state `status` cannot show. */
  rawStatus?: string;
}

export interface SymbolData {
  id?: string;
  ticker: string;
  name: string;
  exchange: string;
  lastPrice: number;
  change24h: number; // percentage
  volume24h: number;
  instrumentType: 'equity' | 'index' | 'option';
  instrumentToken?: string;
  description?: string;
  instrumentClass?: string;
  isActive?: boolean;
  /** Strike grid step for INDEX underlyings (e.g. 50 Nifty, 100 Bank Nifty). */
  strikePriceDiff?: number | null;
  /** Contract lot size for OPTION symbols (e.g. 25, 50, 75). */
  lotSize?: number | null;
  /** Telemetry latency in milliseconds */
  latency_ms?: number | null;
}

export interface SymbolControlConfig {
  enabled: boolean;
  underlyingUserSymbolId?: string;
  underlyingInstrumentToken?: string;
  moneyness?: 'ITM' | 'ATM' | 'OTM';
  offset?: number;
  optionType?: 'CE' | 'PE';
  expiry?: string;
  lastResolvedStrike?: number | null;
  lastResolvedAt?: string | null;
  pendingResolve?: boolean;
  lastResolveError?: string | null;
}

export interface AuditTrailEvent {
  time: string;
  message: string;
  type: 'info' | 'success' | 'warning' | 'error';
}

export interface Broker {
  _id: string;
  name: string;
  is_internal: boolean;
  user_id?: string;
  external_broker_id?: string;
  credentials?: {
    client_id?: string;
    client_secret?: string;
    redirect_uri?: string;
    /** Zerodha (Kite Connect) and Groww */
    api_key?: string;
    api_secret?: string;
    /** Groww: lets the platform renew the session every morning */
    totp_secret?: string;
  };
  /** Always blank from the server: tokens never reach the browser. */
  access_token?: string;
  token_status?: 'valid' | 'expired' | 'missing';
  /** Secret credential keys that are saved (their values are never sent to the browser). */
  secrets_set?: string[];
  /** A broker access token is stored. */
  connected?: boolean;
  /** Zerodha / Groww: today's session from the order gateway's store. */
  session?: BrokerSession;
  created_at: string;
}

export type BrokerSessionState = 'valid' | 'expiring' | 'expired' | 'missing' | 'unknown';

export interface BrokerSession {
  state: BrokerSessionState;
  expires_at: string | null;
  auto_renew: boolean;
}

export interface BrokerSetupField {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  pattern?: string;
  pattern_hint?: string;
}

export interface BrokerPlatformSetup {
  id: 'upstox' | 'zerodha' | 'groww';
  label: string;
  console_url: string;
  login: 'oauth' | 'kite_redirect' | 'groww_token';
  redirect_path: string | null;
  static_ip: boolean;
  session_note: string;
  steps: string[];
  fields: BrokerSetupField[];
}

export interface BrokerSetupInfo {
  static_ips: string[];
  platforms: BrokerPlatformSetup[];
}

export interface BrokerStatusItem extends BrokerSession {
  broker_id: string;
  name: string;
  platform: string;
  live_accounts: number;
  needs_login: boolean;
}

export interface BrokerTestResult {
  ok: boolean;
  message: string;
  step?: 'login' | 'network' | 'broker';
  status?: number;
  available_cash?: number | null;
}

export interface ExternalBroker {
  _id: string;
  external_broker_id: string;
  created_at?: string;
  updated_at?: string;
}

export interface Transaction {
  id: string; // Internal system UUID or Trade/Execution ID
  timestamp: string; // ISO 8601 string
  type?: 'BUY' | 'SELL';
  symbol: string;
  strategyId: string;
  accountId: string;
  quantity?: number;
  price?: number;
  fee: number;
  status?: 'EXECUTED' | 'PENDING' | 'CANCELLED';
  tradeId?: string; // Outer broker-reported execution ID
  orderId?: string;
  filledQty?: number;
  avgPrice?: number;
  notes: string;
  flagged: boolean;
  events: AuditTrailEvent[];
  transactionType?: 'TRADE' | 'DEPOSIT' | 'WITHDRAW' | 'TRANSFER_IN' | 'TRANSFER_OUT';
  changeInBalance?: number;
  openingBalance?: number;
  closingBalance?: number;
}

export interface ColumnPreference {
  id: string;
  label: string;
  visible: boolean;
}

export interface TransactionFilters {
  search: string;
  accounts: string[];
  strategies: string[];
  symbols: string[];
  types: ('BUY' | 'SELL')[];
  statuses: ('EXECUTED' | 'PENDING' | 'CANCELLED')[];
  dateRange: 'today' | '7d' | '30d' | 'all' | 'custom';
  customFrom: string;
  customTo: string;
}

export type ViewScreen = 
  | 'dashboard' 
  | 'live-candlestick'
  | 'transactions' 
  | 'accounts-list' 
  | 'strategies-list' 
  | 'symbols-list' 
  | 'strategy-detail' 
  | 'account-detail' 
  | 'symbol-detail'
  | 'profile'
  | 'brokers-list'
  | 'strategy-templates'
  | 'deployment-analysis'
  | 'volumes'
  | 'container-logs'
  | 'my-strategies'
  | 'strategy-studio'
  | 'explore-strategies';

export interface DeploymentAnalysis {
  deployment_id: string;
  deployment_name: string;
  symbol: string;
  strategy_mode: string;
  time_range: {
    start: string | null;
    end: string | null;
  };
  metrics: {
    total_trades: number;
    realised_pnl: number;
    unrealised_pnl: number;
    total_pnl: number;
    gross_profit: number;
    gross_loss: number;
    profitability_factor: number | string;
    wins: number;
    losses: number;
    win_rate: string;
    max_drawdown: number;
    max_drawup: number;
  };
  time_series: Array<{
    timestamp: string;
    pnl: number;
    trade_id: string;
  }>;
  intraday_trades: Array<{
    timestamp: string;
    time_of_day: string; // HH:MM:SS format
    hour: number;
    minute: number;
    second: number;
    pnl: number;
    trade_id: string;
    type_of_order: string;
  }>;
}

/** One buy/sell cycle grouping associated trades with excursion tracking */
export interface Position {
  id: string;
  positionId: string;
  deploymentId: string;
  symbol: string;
  strategyMode?: string;
  direction: 'LONG' | 'SHORT';
  status: 'OPEN' | 'CLOSED';
  totalSize: number;
  openSize: number;
  averageEntryPrice: number;
  buyPrice: number;
  sellPrice: number;
  realisedPnl: number;
  unrealisedPnl: number;
  maxUp: number;
  maxDown: number;
  maxUpPct: number;
  maxDownPct: number;
  commissionTotal: number;
  openedAt: string;
  closedAt: string | null;
  lastLtp: number;
  trades: any[];
}

export interface TimeSeriesDataPoint {
  timestamp: string;
  pnl: number;
  trade_id: string;
}

export interface IntradayTradeDataPoint {
  timestamp: string;
  time_of_day: string;
  hour: number;
  minute: number;
  second: number;
  pnl: number;
  trade_id: string;
  type_of_order: string;
}

export interface SweepSignalLog {
  _id: string;
  deployment_id: string;
  symbol?: string;
  eventType?: string;
  outcome: string;
  level?: number;
  levelType?: string;
  direction?: string;
  sweepExtreme?: number;
  ltp?: number;
  tickCount?: number;
  timestamp?: number;
  created_at?: string;
}

export interface SweepSignalStats {
  total: number;
  confirmed: number;
  confirmationRate: number;
  byOutcome: Array<{ outcome: string; count: number }>;
  byLevelType: Array<{ levelType: string; count: number }>;
}

export interface Deployment {
  _id: string;
  deployment_name: string;
  strategy_id: string;
  account_id: string;
  symbol: string;
  strategy_mode: string;
  timeframe?: string;
  current_status: string;
  created_at: string;
}

export interface VolumeInfo {
  id: string;
  name: string;
  driver: string;
  mountpoint: string;
  createdAt?: string;
  size?: number;
}

export interface VolumeFile {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  modifiedAt?: string;
  isParent?: boolean;
}
