import crypto from "node:crypto";

/**
 * Only the strategy gateway may call /internal/strategy-gateway. It has its
 * own token (STRATEGY_GATEWAY_TOKEN), separate from BACKTEST_SERVICE_TOKEN,
 * so a leak of one does not open the other. Compared in constant time.
 */
export function tokensEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

export function requireGatewayToken(req, res, next) {
  const expected = process.env.STRATEGY_GATEWAY_TOKEN;
  if (!expected || expected.length < 32) {
    return res.status(503).json({ message: "Strategy gateway auth is not configured" });
  }
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!tokensEqual(token, expected)) {
    return res.status(403).json({ message: "Forbidden" });
  }
  req.gatewayAuth = true;
  return next();
}
