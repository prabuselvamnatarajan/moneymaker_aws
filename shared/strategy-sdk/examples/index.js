// Built-in strategies written with the SDK. BackTestApp publishes them as
// PUBLIC strategies owned by the platform account, and the parity tests in
// shared/strategy-sdk/__tests__ run them against the built-in services.
import { MSB_STRATEGY } from './msb.js';
import { MSB_PTS_STRATEGY } from './msb_pts.js';

export const BUILTIN_SDK_STRATEGIES = Object.freeze({
  msb: MSB_STRATEGY,
  msb_pts: MSB_PTS_STRATEGY,
});
