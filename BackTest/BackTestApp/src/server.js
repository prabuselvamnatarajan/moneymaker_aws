import app, { setAppReady } from "./app.js";
import { connectDB } from "./db/connection.js";

const PORT = process.env.PORT || 4000;

// Start HTTP server immediately so port 80 is listening for reverse-proxy and probes
const server = app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});

// Initialize WebSocket server attached to the HTTP server
try {
  const { initWebSocketServer } = await import("./services/websocketService.js");
  initWebSocketServer(server);
  console.log("✅ WebSocket server initialized successfully");
} catch (err) {
  console.error("⚠️ Failed to initialize WebSocket server:", err.message);
}

// Start the shared Redis client used by request paths (connects in the background).
try {
  const { getSharedRedisClient } = await import("./utils/sharedRedis.js");
  getSharedRedisClient();
} catch (err) {
  console.error("⚠️ Failed to start shared Redis client:", err.message);
}

// Connect to MongoDB and run initial migrations and state sync
(async () => {
  try {
    await connectDB();

    try {
      const { syncAllDeploymentsToRedis } = await import("./services/deployment.js");
      await syncAllDeploymentsToRedis();
      console.log("✅ Initial deployment sync to Redis completed");
    } catch (err) {
      console.error("⚠️ Failed to perform initial deployment sync to Redis:", err.message);
    }

    try {
      const { syncAllActiveSymbolsToRedis } = await import("./services/symbol.js");
      await syncAllActiveSymbolsToRedis();
      console.log("✅ Initial active symbols sync to Redis completed");
    } catch (err) {
      console.error("⚠️ Failed to perform initial active symbols sync to Redis:", err.message);
    }

    try {
      const { syncOrgAccessTokenIfAdmin } = await import("./services/broker.js");
      await syncOrgAccessTokenIfAdmin();
      console.log("✅ Initial Org Upstox access token sync to Redis completed");
    } catch (err) {
      console.error("⚠️ Failed to perform initial Org Upstox access token sync to Redis:", err.message);
    }

    try {
      const { startBacktestCompletionWatcher } = await import("./services/backtestCompletionWatcher.js");
      startBacktestCompletionWatcher();
      console.log("✅ Backtest completion watcher started");
    } catch (err) {
      console.error("⚠️ Failed to start backtest completion watcher:", err.message);
    }

    try {
      const { purgeSecretsFromMainRedis, getSharedRedisClient } = await import("./utils/sharedRedis.js");
      const main = getSharedRedisClient();
      for (let i = 0; main && i < 40 && !main.isReady; i++) await new Promise((r) => setTimeout(r, 100));
      const removed = await purgeSecretsFromMainRedis(main);
      if (removed) console.log(`✅ Removed ${removed} broker token keys left in the main Redis`);
    } catch (err) {
      console.error("⚠️ Failed to clear broker tokens from the main Redis:", err.message);
    }

    try {
      const { ensureBuiltinSdkStrategies } = await import("./services/builtinSdkStrategies.js");
      const { skipped, results } = await ensureBuiltinSdkStrategies();
      if (skipped) console.log(`ℹ️ Built-in Studio strategies not published: ${skipped}`);
      for (const r of results) console.log(`✅ Built-in Studio strategy ${r.key}: ${r.action} (v${r.version})`);
    } catch (err) {
      console.error("⚠️ Failed to publish built-in Studio strategies:", err.message);
    }

    try {
      const { ensureSupportedExternalBrokers } = await import("./services/externalBroker.js");
      await ensureSupportedExternalBrokers();
    } catch (err) {
      console.error("⚠️ Failed to ensure supported external broker platforms:", err.message);
    }

    if (process.env.REDIS_URL) {
      // Groww brokers with a TOTP secret get a fresh session every morning before the open.
      const { refreshGrowwSessions, inGrowwRefreshWindow } = await import("./services/brokerLogin.js");
      const growwTimer = setInterval(() => {
        if (!inGrowwRefreshWindow()) return;
        refreshGrowwSessions().catch((err) => console.error("⚠️ Groww session refresh failed:", err.message));
      }, 10 * 60 * 1000);
      growwTimer.unref();
    }

    setAppReady(true);
    console.log("✅ BacktestApp initialization complete — ready for incoming requests");
  } catch (err) {
    console.error("❌ Critical error during BacktestApp initialization:", err);
    process.exit(1);
  }
})();

