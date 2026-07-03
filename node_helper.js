const NodeHelper = require("node_helper");
const fs = require("fs");
const path = require("path");
const providers = require("./providers");
const HistoryManager = require("./lib/history-manager");

module.exports = NodeHelper.create({
  start: function() {
    this.log("MMM-Fintech node_helper started");
    this.dataPath = path.join(this.path, "cache.json");
    this.manualHoldingsPath = path.join(this.path, "manual-holdings.json");
    this.runtimeStatePath = path.join(this.path, "runtime-state.json");
    this.tradeDetectionStatePath = path.join(this.path, "trade-detection-state.json");
    this.forceSyncFlagPath = path.join(this.path, "force-sync.flag");
    this.cryptoPriceInterval = null;
    this.stockPriceInterval = null;
    this.holdingsTimeout = null;
    this.forceSyncPollInterval = null;
    this.tradeDetectionInterval = null;
    this.lastError = null;
    this.invalidSymbols = [];
    this.rateLimitedSymbols = [];
    this.snaptradeAuthError = false;
    this.snaptradeTimeoutError = false;
    this.providers = {};
    this.conversionRate = 1;
    this.postClosePollByType = {};
    this.lastMarketStatusLog = {};
    this.marketStateCache = null;
    this.marketStateTimeout = null;
    this.historyManager = null;
    this.pendingHistoryRequests = [];
    this.runtimeStarted = false;
    this.isSyncingHoldings = false;
    this.isPollingTradeDetection = false;
    this.instances = {};
    this.primaryInstanceId = null;
    this.providersInitialized = false;
    this.tradeDetectionState = null;
    this.startForceSyncWatcher();
    if (!this.bootstrapInstancesFromMagicMirrorConfig()) {
      this.restorePersistedRuntimeState();
    }
  },

  log: function(msg) {
    console.log("[MMM-Fintech] " + msg);
  },

  logError: function(category, message, details) {
    this.lastError = {
      category: category,
      message: message,
      details: details || null,
      timestamp: new Date().toISOString()
    };
    this.log("ERROR [" + category + "] " + message + (details ? " - " + details : ""));
  },

  clearError: function() {
    this.lastError = null;
  },

  logWarning: function(category, message, details) {
    this.log("WARN [" + category + "] " + message + (details ? " - " + details : ""));
  },

  startForceSyncWatcher: function() {
    var self = this;

    if (this.forceSyncPollInterval) {
      clearInterval(this.forceSyncPollInterval);
    }

    this.forceSyncPollInterval = setInterval(function() {
      self.checkForceSyncFlag();
    }, 15000);
  },

  normalizeTradeDetectionConfig: function(rawConfig) {
    var config = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
    var pollIntervalMs = parseInt(config.pollIntervalMs, 10);
    var checkIntervalSeconds = parseInt(config.checkIntervalSeconds, 10);
    var cooldownMs = parseInt(config.cooldownMs, 10);
    var accountIds = Array.isArray(config.accountIds) ? config.accountIds : [];
    var accountNames = Array.isArray(config.accountNames) ? config.accountNames : [];

    return {
      enabled: !!config.enabled,
      autoSubscribe: !!config.autoSubscribe,
      includePending: !!config.includePending,
      baselineOnStart: config.baselineOnStart !== false,
      pollIntervalMs: Number.isFinite(pollIntervalMs) && pollIntervalMs >= 60000 ? pollIntervalMs : (5 * 60 * 1000),
      checkIntervalSeconds: Number.isFinite(checkIntervalSeconds) && checkIntervalSeconds >= 60 ? checkIntervalSeconds : 300,
      cooldownMs: Number.isFinite(cooldownMs) && cooldownMs >= 0 ? cooldownMs : (10 * 60 * 1000),
      accountIds: accountIds.filter(function(value) {
        return typeof value === "string" && value.trim().length > 0;
      }),
      accountNames: accountNames.filter(function(value) {
        return typeof value === "string" && value.trim().length > 0;
      }).map(function(value) {
        return value.toLowerCase();
      })
    };
  },

  getTradeDetectionConfig: function() {
    return this.normalizeTradeDetectionConfig(this.config && this.config.snaptradeTradeDetection);
  },

  isTradeDetectionEnabled: function() {
    var config = this.getTradeDetectionConfig();
    return !!(
      config.enabled &&
      this.providers &&
      this.providers.snaptrade &&
      typeof this.providers.snaptrade.listRecentOrders === "function"
    );
  },

  clearTradeDetectionWatcher: function() {
    if (this.tradeDetectionInterval) {
      clearInterval(this.tradeDetectionInterval);
      this.tradeDetectionInterval = null;
    }
  },

  scheduleTradeDetectionWatcher: function() {
    var self = this;
    var config = this.getTradeDetectionConfig();

    this.clearTradeDetectionWatcher();

    if (!this.isTradeDetectionEnabled()) {
      return;
    }

    this.log("SnapTrade trade detection checks scheduled every " + (config.pollIntervalMs / 60000) + " minutes");

    this.tradeDetectionInterval = setInterval(function() {
      self.pollTradeDetection();
    }, config.pollIntervalMs);
  },

  loadTradeDetectionState: function() {
    if (this.tradeDetectionState) {
      return this.tradeDetectionState;
    }

    var fallback = {
      accounts: {},
      subscriptions: {},
      lastTriggeredAt: null,
      savedAt: null
    };

    if (!fs.existsSync(this.tradeDetectionStatePath)) {
      this.tradeDetectionState = fallback;
      return this.tradeDetectionState;
    }

    try {
      var parsed = JSON.parse(fs.readFileSync(this.tradeDetectionStatePath, "utf8"));
      this.tradeDetectionState = Object.assign({}, fallback, parsed || {});
      if (!this.tradeDetectionState.accounts || typeof this.tradeDetectionState.accounts !== "object") {
        this.tradeDetectionState.accounts = {};
      }
      if (!this.tradeDetectionState.subscriptions || typeof this.tradeDetectionState.subscriptions !== "object") {
        this.tradeDetectionState.subscriptions = {};
      }
      return this.tradeDetectionState;
    } catch (error) {
      this.logWarning("TRADE_DETECTION", "Failed to parse trade detection state", error.message);
      this.tradeDetectionState = fallback;
      return this.tradeDetectionState;
    }
  },

  saveTradeDetectionState: function() {
    if (!this.tradeDetectionState) {
      return;
    }

    try {
      this.tradeDetectionState.savedAt = new Date().toISOString();
      fs.writeFileSync(this.tradeDetectionStatePath, JSON.stringify(this.tradeDetectionState, null, 2));
    } catch (error) {
      this.logWarning("TRADE_DETECTION", "Failed to persist trade detection state", error.message);
    }
  },

  isSnaptradeFeatureDeniedError: function(error) {
    var status = error && error.response && error.response.status;
    return status === 401 || status === 403;
  },

  selectTradeDetectionAccounts: function(accounts, config) {
    var filtered = Array.isArray(accounts) ? accounts.slice() : [];

    if (config.accountIds.length > 0) {
      filtered = filtered.filter(function(account) {
        return config.accountIds.indexOf(account.id) !== -1;
      });
    }

    if (config.accountNames.length > 0) {
      filtered = filtered.filter(function(account) {
        var haystack = [
          account.name || "",
          account.institution_name || ""
        ].join(" ").toLowerCase();
        for (var i = 0; i < config.accountNames.length; i++) {
          if (haystack.indexOf(config.accountNames[i]) !== -1) {
            return true;
          }
        }
        return false;
      });
    }

    return filtered;
  },

  getRecentOrderTime: function(order) {
    if (!order || typeof order !== "object") {
      return null;
    }

    var candidates = [
      order.time_executed,
      order.time_updated,
      order.time_placed,
      order.timestamp,
      order.created_date
    ];

    for (var i = 0; i < candidates.length; i++) {
      if (!candidates[i]) {
        continue;
      }
      var parsed = new Date(candidates[i]);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed.toISOString();
      }
    }

    return null;
  },

  buildRecentOrderMarker: function(order) {
    if (!order || typeof order !== "object") {
      return "unknown";
    }

    return [
      order.brokerage_order_id || "",
      order.brokerage_group_order_id || "",
      order.status || "",
      order.action || "",
      order.filled_quantity || "",
      order.total_quantity || "",
      this.getRecentOrderTime(order) || ""
    ].join("|");
  },

  summarizeRecentOrder: function(order) {
    var symbol = "";
    if (order && order.universal_symbol && order.universal_symbol.symbol) {
      symbol = order.universal_symbol.symbol;
    } else if (order && order.option_symbol && order.option_symbol.symbol) {
      symbol = order.option_symbol.symbol;
    }

    return {
      brokerageOrderId: order && order.brokerage_order_id ? order.brokerage_order_id : null,
      symbol: symbol || null,
      action: order && order.action ? order.action : null,
      status: order && order.status ? order.status : null,
      filledQuantity: order && order.filled_quantity ? order.filled_quantity : null,
      time: this.getRecentOrderTime(order)
    };
  },

  ensureTradeDetectionSubscriptions: async function(accounts, config, state) {
    if (!config.autoSubscribe || !accounts.length) {
      return;
    }

    var subscriptions = await this.providers.snaptrade.listTradeDetectionSubscriptions();
    var activeByAccountId = {};
    for (var i = 0; i < subscriptions.length; i++) {
      var subscription = subscriptions[i];
      var accountId = subscription.account_id || subscription.accountId || subscription.brokerage_account_id;
      if (accountId) {
        activeByAccountId[accountId] = subscription;
        state.subscriptions[accountId] = {
          active: true,
          checkIntervalSeconds: subscription.check_interval_seconds || subscription.checkIntervalSeconds || null,
          status: subscription.status || null,
          updatedAt: new Date().toISOString()
        };
      }
    }

    for (var j = 0; j < accounts.length; j++) {
      var account = accounts[j];
      if (activeByAccountId[account.id]) {
        continue;
      }

      var created = await this.providers.snaptrade.addTradeDetectionSubscription(account.id, config.checkIntervalSeconds);
      state.subscriptions[account.id] = {
        active: true,
        checkIntervalSeconds: created && (created.check_interval_seconds || created.checkIntervalSeconds) || config.checkIntervalSeconds,
        status: created && created.status ? created.status : "created",
        updatedAt: new Date().toISOString()
      };
      this.log("Created SnapTrade Trade Detection subscription for " + (account.name || account.id));
    }
  },

  pollTradeDetection: async function() {
    var self = this;
    var config = this.getTradeDetectionConfig();

    if (!config.enabled || !this.providers.snaptrade) {
      return;
    }

    if (this.isPollingTradeDetection) {
      this.log("Trade detection poll already in progress, skipping duplicate request");
      return;
    }

    this.isPollingTradeDetection = true;

    try {
      var state = this.loadTradeDetectionState();
      var accounts = await this.providers.snaptrade.listAccounts();
      var selectedAccounts = this.selectTradeDetectionAccounts(accounts, config);

      if (selectedAccounts.length === 0) {
        this.logWarning("TRADE_DETECTION", "Trade detection enabled but no matching SnapTrade accounts were selected");
        return;
      }

      try {
        await this.ensureTradeDetectionSubscriptions(selectedAccounts, config, state);
      } catch (subscriptionError) {
        if (this.isSnaptradeFeatureDeniedError(subscriptionError)) {
          this.logWarning("TRADE_DETECTION", "Trade Detection subscription management is not available for this SnapTrade client", subscriptionError.message);
        } else {
          this.logWarning("TRADE_DETECTION", "Failed to manage Trade Detection subscriptions", subscriptionError.message);
        }
      }

      var nowIso = new Date().toISOString();
      var shouldForceSync = false;
      var triggerSummaries = [];

      for (var i = 0; i < selectedAccounts.length; i++) {
        var account = selectedAccounts[i];
        var orders = await this.providers.snaptrade.listRecentOrders(account.id, !config.includePending);
        var accountState = state.accounts[account.id] || {};
        var normalizedOrders = [];

        for (var j = 0; j < orders.length; j++) {
          normalizedOrders.push({
            marker: this.buildRecentOrderMarker(orders[j]),
            time: this.getRecentOrderTime(orders[j]),
            summary: this.summarizeRecentOrder(orders[j])
          });
        }

        normalizedOrders.sort(function(a, b) {
          var aTime = a.time ? new Date(a.time).getTime() : 0;
          var bTime = b.time ? new Date(b.time).getTime() : 0;
          return bTime - aTime;
        });

        if (normalizedOrders.length === 0) {
          accountState.lastCheckedAt = nowIso;
          accountState.accountName = account.name || null;
          state.accounts[account.id] = accountState;
          continue;
        }

        var newest = normalizedOrders[0];
        var hasBaseline = !!accountState.lastSeenMarker;
        var changed = newest.marker !== accountState.lastSeenMarker;

        accountState.lastSeenMarker = newest.marker;
        accountState.lastSeenTime = newest.time;
        accountState.lastSeenSummary = newest.summary;
        accountState.lastCheckedAt = nowIso;
        accountState.accountName = account.name || null;
        state.accounts[account.id] = accountState;

        if (!hasBaseline && config.baselineOnStart) {
          continue;
        }

        if (changed) {
          shouldForceSync = true;
          triggerSummaries.push((account.name || account.id) + " " + JSON.stringify(newest.summary));
        }
      }

      if (shouldForceSync) {
        var lastTriggeredAtMs = state.lastTriggeredAt ? new Date(state.lastTriggeredAt).getTime() : 0;
        var nowMs = Date.now();
        if (!lastTriggeredAtMs || (nowMs - lastTriggeredAtMs) >= config.cooldownMs) {
          state.lastTriggeredAt = new Date(nowMs).toISOString();
          this.log("SnapTrade trade detection saw new recent order activity: " + triggerSummaries.join("; "));
          this.forceSyncHoldings("SnapTrade trade detection");
        } else {
          this.log("SnapTrade trade detection saw new activity but cooldown is still active");
        }
      }

      this.saveTradeDetectionState();
    } catch (error) {
      if (this.isSnaptradeFeatureDeniedError(error)) {
        this.logWarning("TRADE_DETECTION", "Recent-order polling is not available for this SnapTrade client", error.message);
      } else {
        this.logWarning("TRADE_DETECTION", "Trade detection poll failed", error.message);
      }
    } finally {
      self.isPollingTradeDetection = false;
    }
  },

  getMagicMirrorRoot: function() {
    return path.resolve(this.path, "..", "..");
  },

  getMagicMirrorConfigPath: function() {
    var envConfigPath = process.env.MM_CONFIG_FILE;
    if (envConfigPath) {
      return path.isAbsolute(envConfigPath)
        ? envConfigPath
        : path.join(this.getMagicMirrorRoot(), envConfigPath);
    }

    var defaultConfigPath = path.join(this.getMagicMirrorRoot(), "config", "config.js");
    return fs.existsSync(defaultConfigPath) ? defaultConfigPath : null;
  },

  loadMagicMirrorConfig: function() {
    var configPath = this.getMagicMirrorConfigPath();
    if (!configPath || !fs.existsSync(configPath)) {
      return null;
    }

    try {
      delete require.cache[require.resolve(configPath)];
      return {
        path: configPath,
        config: require(configPath)
      };
    } catch (error) {
      this.logWarning("CONFIG", "Failed to load MagicMirror config", error.message);
      return null;
    }
  },

  bootstrapInstancesFromMagicMirrorConfig: function() {
    var loaded = this.loadMagicMirrorConfig();
    if (!loaded || !loaded.config || !Array.isArray(loaded.config.modules)) {
      return false;
    }

    var fintechModules = [];
    for (var i = 0; i < loaded.config.modules.length; i++) {
      var moduleEntry = loaded.config.modules[i];
      if (!moduleEntry || moduleEntry.disabled || moduleEntry.module !== "MMM-Fintech") {
        continue;
      }

      fintechModules.push({
        identifier: "startup_config_" + i + "_MMM-Fintech",
        config: moduleEntry.config || {}
      });
    }

    if (fintechModules.length === 0) {
      return false;
    }

    this.instances = {};
    this.primaryInstanceId = null;

    for (var j = 0; j < fintechModules.length; j++) {
      this.registerInstance(fintechModules[j].identifier, fintechModules[j].config);
    }

    this.ensureHistoryManager();
    this.initProviders();
    this.ensureRuntimeStarted();
    this.syncIfStale();
    this.log("Bootstrapped " + fintechModules.length + " MMM-Fintech instance(s) from " + loaded.path);
    return true;
  },

  checkForceSyncFlag: function() {
    if (!fs.existsSync(this.forceSyncFlagPath)) {
      return;
    }

    try {
      fs.unlinkSync(this.forceSyncFlagPath);
    } catch (error) {
      this.logWarning("FORCE_SYNC", "Failed to clear force sync flag", error.message);
      return;
    }

    this.forceSyncHoldings("flag file");
  },

  persistRuntimeState: function() {
    try {
      var payload = {
        primaryInstanceId: this.primaryInstanceId,
        instances: this.instances,
        savedAt: new Date().toISOString()
      };
      fs.writeFileSync(this.runtimeStatePath, JSON.stringify(payload, null, 2));
    } catch (error) {
      this.logWarning("STATE", "Failed to persist runtime state", error.message);
    }
  },

  restorePersistedRuntimeState: function() {
    if (!fs.existsSync(this.runtimeStatePath)) {
      return false;
    }

    try {
      var persisted = JSON.parse(fs.readFileSync(this.runtimeStatePath, "utf8"));
      if (!persisted || !persisted.instances || Object.keys(persisted.instances).length === 0) {
        return false;
      }

      this.instances = persisted.instances;
      this.primaryInstanceId = persisted.primaryInstanceId || Object.keys(this.instances)[0] || null;
      this.refreshRuntimeConfig();
      this.ensureHistoryManager();
      this.initProviders();
      this.ensureRuntimeStarted();
      this.syncIfStale();
      this.log("Restored persisted runtime state for " + Object.keys(this.instances).length + " MMM-Fintech instance(s)");
      return true;
    } catch (error) {
      this.logWarning("STATE", "Failed to restore runtime state", error.message);
      return false;
    }
  },

  forceSyncHoldings: function(reason) {
    if (!this.config) {
      this.bootstrapInstancesFromMagicMirrorConfig();
    }

    if (!this.config) {
      this.restorePersistedRuntimeState();
    }

    if (!this.config) {
      this.logWarning("FORCE_SYNC", "No runtime config available yet; skipping force sync", reason || "manual");
      return;
    }

    this.ensureHistoryManager();
    this.initProviders();
    this.ensureRuntimeStarted();

    this.log("Force sync requested" + (reason ? " via " + reason : ""));
    this.syncHoldings();
  },


  calculateTotalChange24h: function(holdings, totalValue, cryptoAsForex) {
    if (!holdings || holdings.length === 0 || totalValue <= 0) {
      return null;
    }
    var weightedSum = 0;
    var includedValue = 0;
    cryptoAsForex = cryptoAsForex || [];
    for (var i = 0; i < holdings.length; i++) {
      var h = holdings[i];
      if (h.type === "crypto" && cryptoAsForex.indexOf(h.symbol) !== -1) {
        continue;
      }
      if (h.value && h.change24h !== null && h.change24h !== undefined) {
        weightedSum += h.value * h.change24h;
        includedValue += h.value;
      }
    }
    if (includedValue <= 0) {
      return null;
    }
    return weightedSum / includedValue;
  },

  getHoldingCacheKey: function(symbol, type) {
    return (symbol || "") + ":" + (type || "crypto");
  },

  buildHoldingLookup: function(holdings) {
    var lookup = {};
    if (!Array.isArray(holdings)) {
      return lookup;
    }

    for (var i = 0; i < holdings.length; i++) {
      var holding = holdings[i];
      lookup[this.getHoldingCacheKey(holding.symbol, holding.type)] = holding;
    }

    return lookup;
  },

  loadExistingCache: function() {
    if (!fs.existsSync(this.dataPath)) {
      return null;
    }

    try {
      return JSON.parse(fs.readFileSync(this.dataPath, "utf8"));
    } catch (error) {
      this.logWarning("CACHE", "Failed to parse existing cache", error.message);
      return null;
    }
  },

  restoreCachedHoldingValue: function(holding, cachedHolding, reason) {
    if (!holding || !cachedHolding) {
      return false;
    }

    if ((holding.type || "crypto") !== "mutual_fund") {
      return false;
    }

    if (!(cachedHolding.price > 0) || !(cachedHolding.value > 0)) {
      return false;
    }

    holding.price = cachedHolding.price;
    holding.change24h = cachedHolding.change24h;
    holding.value = holding.quantity * holding.price;
    this.logWarning("PRICE_FALLBACK", "Preserving cached mutual fund value for " + holding.symbol, reason);
    return true;
  },

  hasRecoverableMutualFundGaps: function(cache) {
    if (!cache || !Array.isArray(cache.holdings) || !this.providers.eodhd) {
      return false;
    }

    var invalidLookup = {};
    var invalidSymbols = Array.isArray(cache.invalidSymbols) ? cache.invalidSymbols : [];
    for (var i = 0; i < invalidSymbols.length; i++) {
      invalidLookup[invalidSymbols[i]] = true;
    }

    for (var j = 0; j < cache.holdings.length; j++) {
      var holding = cache.holdings[j];
      if ((holding.type || "crypto") !== "mutual_fund") {
        continue;
      }

      if (invalidLookup[holding.symbol]) {
        return true;
      }

      if ((holding.costBasis > 0 || holding.openPnl > 0 || holding.quantity > 0) &&
          (!holding.price || !holding.value)) {
        return true;
      }
    }

    return false;
  },

  getCurrentMarketStatus: function() {
    var usEquityStatus = this.getCachedUSEquityMarketOpen();

    return {
      stock: usEquityStatus !== null ? usEquityStatus : this.canUpdateAssetType("stock"),
      etf: usEquityStatus !== null ? usEquityStatus : this.canUpdateAssetType("etf"),
      mutual_fund: usEquityStatus !== null ? usEquityStatus : this.canUpdateAssetType("mutual_fund"),
      forex: this.canUpdateAssetType("forex")
    };
  },

  getInstanceIds: function() {
    return Object.keys(this.instances);
  },

  getPrimaryInstanceConfig: function() {
    if (this.primaryInstanceId && this.instances[this.primaryInstanceId]) {
      return this.instances[this.primaryInstanceId].config;
    }

    var instanceIds = this.getInstanceIds();
    if (instanceIds.length > 0) {
      this.primaryInstanceId = instanceIds[0];
      return this.instances[this.primaryInstanceId].config;
    }

    return null;
  },

  getMergedIntervalConfig: function(key, fallback, mode) {
    var instanceIds = this.getInstanceIds();
    var selectedValue = null;

    for (var i = 0; i < instanceIds.length; i++) {
      var value = this.instances[instanceIds[i]].config[key];
      if (typeof value !== "number" || value <= 0) {
        continue;
      }

      if (selectedValue === null) {
        selectedValue = value;
      } else if (mode === "max") {
        selectedValue = Math.max(selectedValue, value);
      } else {
        selectedValue = Math.min(selectedValue, value);
      }
    }

    return selectedValue !== null ? selectedValue : fallback;
  },

  getEarliestSyncTime: function(fallback) {
    var instanceIds = this.getInstanceIds();
    var selectedValue = null;
    var selectedMinutes = null;

    for (var i = 0; i < instanceIds.length; i++) {
      var value = this.instances[instanceIds[i]].config.holdingsSyncTime;
      if (typeof value !== "string") {
        continue;
      }

      var parts = value.split(":");
      if (parts.length !== 2) {
        continue;
      }

      var hours = parseInt(parts[0], 10);
      var minutes = parseInt(parts[1], 10);
      if (!Number.isFinite(hours) || !Number.isFinite(minutes)) {
        continue;
      }

      var totalMinutes = (hours * 60) + minutes;
      if (selectedMinutes === null || totalMinutes < selectedMinutes) {
        selectedMinutes = totalMinutes;
        selectedValue = value;
      }
    }

    return selectedValue || fallback;
  },

  buildRuntimeConfig: function() {
    var primaryConfig = this.getPrimaryInstanceConfig();
    if (!primaryConfig) {
      return this.config || null;
    }

    var runtimeConfig = Object.assign({}, primaryConfig);
    runtimeConfig.cryptoPriceUpdateInterval = this.getMergedIntervalConfig(
      "cryptoPriceUpdateInterval",
      primaryConfig.cryptoPriceUpdateInterval || 5 * 60 * 1000,
      "min"
    );
    runtimeConfig.stockPriceUpdateInterval = this.getMergedIntervalConfig(
      "stockPriceUpdateInterval",
      primaryConfig.stockPriceUpdateInterval || 20 * 60 * 1000,
      "min"
    );
    runtimeConfig.historyRetention = this.getMergedIntervalConfig(
      "historyRetention",
      primaryConfig.historyRetention || 1825,
      "max"
    );
    runtimeConfig.hourlyRetention = this.getMergedIntervalConfig(
      "hourlyRetention",
      primaryConfig.hourlyRetention || 720,
      "max"
    );
    runtimeConfig.holdingsSyncTime = this.getEarliestSyncTime(primaryConfig.holdingsSyncTime || "07:45");
    return runtimeConfig;
  },

  syncHistoryManagerConfig: function() {
    if (!this.historyManager || !this.config) {
      return;
    }

    this.historyManager.config = this.config;
    this.historyManager.retentionDays = this.config.historyRetention || 1825;
    this.historyManager.hourlyRetentionHours = this.config.hourlyRetention || 720;
  },

  refreshProviderConfigs: function() {
    var providerNames = Object.keys(this.providers);
    for (var i = 0; i < providerNames.length; i++) {
      this.providers[providerNames[i]].config = this.config;
    }
  },

  refreshRuntimeConfig: function() {
    this.config = this.buildRuntimeConfig();
    this.syncHistoryManagerConfig();
    this.refreshProviderConfigs();

    if (this.runtimeStarted) {
      this.schedulePriceUpdates();
      this.scheduleNextHoldingsSync();
      this.scheduleTradeDetectionWatcher();
    }
  },

  registerInstance: function(identifier, config) {
    if (!identifier) {
      return;
    }

    if (!this.primaryInstanceId) {
      this.primaryInstanceId = identifier;
    }

    var existing = this.instances[identifier] || {};
    var instanceConfig = config || existing.config || {};

    this.instances[identifier] = {
      config: instanceConfig,
      selectedPeriod: existing.selectedPeriod || instanceConfig.chartPeriod || "1M"
    };

    this.refreshRuntimeConfig();
    this.persistRuntimeState();
  },

  setInstancePeriod: function(identifier, period) {
    if (!identifier || !period || !this.instances[identifier]) {
      return;
    }

    this.instances[identifier].selectedPeriod = period;
  },

  sendDataToInstance: function(identifier, cache) {
    if (!identifier) {
      return;
    }

    var payload = Object.assign({}, cache, { identifier: identifier });
    this.sendSocketNotification("MMM-FINTECH_DATA", payload);
  },

  broadcastData: function(cache) {
    var instanceIds = this.getInstanceIds();
    for (var i = 0; i < instanceIds.length; i++) {
      this.sendDataToInstance(instanceIds[i], cache);
    }
  },

  instanceHasChartsEnabled: function(identifier) {
    return !!(
      identifier &&
      this.instances[identifier] &&
      this.instances[identifier].config &&
      this.instances[identifier].config.showCharts
    );
  },

  socketNotificationReceived: async function(notification, payload) {
    payload = payload || {};

    if (notification === "MMM-FINTECH_INIT") {
      this.registerInstance(payload.identifier, payload.config);
      this.ensureHistoryManager();
      this.initProviders();
      if (!this.marketStateCache) {
        await this.refreshMarketStateWithTimeout(1500);
      }
      this.loadCachedData(payload.identifier);
      this.ensureRuntimeStarted();
      this.syncIfStale();
      this.flushPendingHistoryRequests(payload.identifier);
    }

    if (notification === "MMM-FINTECH_SYNC") {
      this.ensureRuntimeStarted();
      this.syncIfStale();
    }

    if (notification === "MMM-FINTECH_FORCE_SYNC") {
      this.forceSyncHoldings("socket notification");
    }

    if (notification === "MMM-FINTECH_GET_HISTORY") {
      this.log("Received history request for " + payload.identifier + " period: " + payload.period);
      if (!this.ensureHistoryManager()) {
        this.pendingHistoryRequests.push({
          identifier: payload.identifier,
          period: payload.period
        });
        this.log("Deferring history request until initialization completes");
        return;
      }
      this.setInstancePeriod(payload.identifier, payload.period);
      this.sendHistoryDataForInstance(payload.identifier, payload.period);
    }
  },

  ensureHistoryManager: function(configOverride) {
    if (configOverride) {
      this.config = configOverride;
    }

    if (!this.config) {
      this.config = this.buildRuntimeConfig();
    }

    if (!this.config) {
      return false;
    }

    if (!this.historyManager) {
      this.historyManager = new HistoryManager(this.path, this.config);
    } else {
      this.syncHistoryManagerConfig();
    }
    return true;
  },

  flushPendingHistoryRequests: function(identifier) {
    if (!this.pendingHistoryRequests.length || !this.ensureHistoryManager()) {
      return;
    }

    var requests = [];
    var remaining = [];
    for (var i = 0; i < this.pendingHistoryRequests.length; i++) {
      var request = this.pendingHistoryRequests[i];
      if (!identifier || request.identifier === identifier) {
        requests.push(request);
      } else {
        remaining.push(request);
      }
    }
    this.pendingHistoryRequests = remaining;

    for (var j = 0; j < requests.length; j++) {
      this.setInstancePeriod(requests[j].identifier, requests[j].period);
      this.sendHistoryDataForInstance(requests[j].identifier, requests[j].period);
    }
  },

  initProviders: function() {
    if (this.providersInitialized) {
      this.refreshProviderConfigs();
      return;
    }

    var coinbase = providers.createProvider("coinbase");
    if (coinbase.init(this.config, this.path)) {
      this.providers.coinbase = coinbase;
      this.log("Coinbase provider initialized");
    } else {
      this.log("Coinbase provider not configured (optional)");
    }

    var twelvedata = providers.createProvider("twelvedata");
    if (twelvedata.init(this.config, this.path)) {
      this.providers.twelvedata = twelvedata;
      this.log("TwelveData provider initialized");
    } else {
      this.log("TwelveData provider not configured (optional)");
    }

    var eodhd = providers.createProvider("eodhd");
    if (eodhd.init(this.config, this.path)) {
      this.providers.eodhd = eodhd;
      this.log("EODHD provider initialized");
    } else {
      this.log("EODHD provider not configured (optional)");
    }

    var snaptrade = providers.createProvider("snaptrade");
    if (snaptrade.init(this.config, this.path)) {
      this.providers.snaptrade = snaptrade;
      this.log("SnapTrade provider initialized");
    } else {
      this.log("SnapTrade provider not configured (optional)");
    }

    if (!this.providers.coinbase && !this.providers.twelvedata && !this.providers.eodhd && !this.providers.snaptrade) {
      this.logError("INIT", "No providers initialized");
      this.sendSocketNotification("MMM-FINTECH_ERROR", { hasError: true });
    }

    this.providersInitialized = true;
  },

  getProviderForSymbol: function(holding) {
    var assetType = holding.type || "crypto";

    if (assetType === "cash") {
      return null;
    }

    if (assetType === "mutual_fund" && this.providers.eodhd) {
      return this.providers.eodhd;
    }

    var providerName = providers.getProviderForAssetType(assetType);

    if (providerName && this.providers[providerName]) {
      return this.providers[providerName];
    }

    if (assetType === "crypto") {
      return this.providers.coinbase;
    }

    return this.providers.twelvedata || null;
  },

  shouldRefreshEODHDMutualFund: function(holding, cache) {
    if ((holding.type || "crypto") !== "mutual_fund") {
      return true;
    }

    if (!this.providers.eodhd) {
      return true;
    }

    var lastUpdate = cache && cache.lastMutualFundPriceUpdate ? new Date(cache.lastMutualFundPriceUpdate) : null;
    if (!lastUpdate || Number.isNaN(lastUpdate.getTime())) {
      return true;
    }

    return (Date.now() - lastUpdate.getTime()) >= (20 * 60 * 60 * 1000);
  },

  fetchConversionRate: async function() {
    var currency = this.config.currency || "USD";

    if (currency === "USD") {
      this.conversionRate = 1;
      return;
    }

    if (!this.providers.twelvedata) {
      this.log("TwelveData not available for currency conversion, using USD");
      this.conversionRate = 1;
      return;
    }

    try {
      var pair = "USD/" + currency;
      var rateData = await this.providers.twelvedata.fetchForexRate(pair);
      this.conversionRate = rateData.rate;
      this.log("Conversion rate USD/" + currency + ": " + this.conversionRate.toFixed(4));
    } catch (error) {
      this.logError("CONVERSION", "Failed to fetch conversion rate for " + currency, error.message);
      this.conversionRate = 1;
    }
  },

  schedulePriceUpdates: function() {
    var self = this;
    var cryptoInterval = this.config.cryptoPriceUpdateInterval || 5 * 60 * 1000;
    var stockInterval = this.config.stockPriceUpdateInterval || 20 * 60 * 1000;

    if (this.cryptoPriceInterval) {
      clearInterval(this.cryptoPriceInterval);
    }
    if (this.stockPriceInterval) {
      clearInterval(this.stockPriceInterval);
    }

    this.log("Crypto price updates scheduled every " + (cryptoInterval / 60000) + " minutes");
    this.log("Stock/ETF/Forex price updates scheduled every " + (stockInterval / 60000) + " minutes");

    this.cryptoPriceInterval = setInterval(function() {
      self.updatePricesByType("crypto");
    }, cryptoInterval);

    this.stockPriceInterval = setInterval(function() {
      self.updatePricesByType("stock");
    }, stockInterval);
  },

  ensureRuntimeStarted: function() {
    if (this.runtimeStarted) {
      return;
    }

    this.runtimeStarted = true;
    this.refreshMarketState();
    this.schedulePriceUpdates();
    this.scheduleNextHoldingsSync();
    this.scheduleTradeDetectionWatcher();
  },

  getCachedUSEquityMarketOpen: function() {
    if (!this.marketStateCache || typeof this.marketStateCache.isOpen !== "boolean") {
      return null;
    }

    return this.marketStateCache.isOpen;
  },

  selectPrimaryUSEquityState: function(states) {
    if (!Array.isArray(states) || states.length === 0) {
      return null;
    }

    var preferredCodes = ["XNYS", "XNAS", "XNGS", "XNMS", "XNCM"];

    for (var i = 0; i < preferredCodes.length; i++) {
      for (var j = 0; j < states.length; j++) {
        if (states[j] && states[j].code === preferredCodes[i]) {
          return states[j];
        }
      }
    }

    return states[0];
  },

  parseClockDurationToMs: function(durationStr) {
    if (!durationStr || typeof durationStr !== "string") {
      return null;
    }

    var parts = durationStr.split(":");
    if (parts.length !== 3) {
      return null;
    }

    var hours = parseInt(parts[0], 10);
    var minutes = parseInt(parts[1], 10);
    var seconds = parseInt(parts[2], 10);
    if (Number.isNaN(hours) || Number.isNaN(minutes) || Number.isNaN(seconds)) {
      return null;
    }

    return ((hours * 60 * 60) + (minutes * 60) + seconds) * 1000;
  },

  getNextMarketStateRefreshDelay: function(state) {
    var fallbackMs = 15 * 60 * 1000;

    if (!state) {
      return fallbackMs;
    }

    var nextTransitionMs = state.is_market_open ?
      this.parseClockDurationToMs(state.time_to_close) :
      this.parseClockDurationToMs(state.time_to_open);

    if (nextTransitionMs === null) {
      return fallbackMs;
    }

    return Math.max(60 * 1000, nextTransitionMs + (60 * 1000));
  },

  scheduleNextMarketStateRefresh: function(delayMs) {
    var self = this;

    if (this.marketStateTimeout) {
      clearTimeout(this.marketStateTimeout);
    }

    this.marketStateTimeout = setTimeout(function() {
      self.marketStateTimeout = null;
      self.refreshMarketState();
    }, delayMs);
  },

  refreshMarketStateWithTimeout: async function(timeoutMs) {
    var self = this;
    var timeout = typeof timeoutMs === "number" ? timeoutMs : 1500;
    var timeoutId = null;
    var settled = false;

    var timeoutPromise = new Promise(function(resolve) {
      timeoutId = setTimeout(function() {
        if (settled || self.marketStateCache) {
          settled = true;
          resolve(false);
          return;
        }
        settled = true;
        resolve(false);
      }, timeout);
    });

    return Promise.race([
      this.refreshMarketState().then(function(result) {
        if (!settled) {
          settled = true;
        }
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        return result;
      }),
      timeoutPromise
    ]);
  },

  refreshMarketState: async function() {
    if (!this.providers.twelvedata || typeof this.providers.twelvedata.fetchMarketState !== "function") {
      return false;
    }

    try {
      var states = await this.providers.twelvedata.fetchMarketState({ country: "United States" });
      var primaryState = this.selectPrimaryUSEquityState(states);

      if (primaryState && typeof primaryState.is_market_open === "boolean") {
        this.marketStateCache = {
          source: primaryState.code || primaryState.name || "US",
          isOpen: primaryState.is_market_open,
          fetchedAt: new Date().toISOString(),
          raw: primaryState
        };
        this.log("Twelve Data market_state: " + this.marketStateCache.source + " is " + (this.marketStateCache.isOpen ? "open" : "closed"));
        this.applyMarketStatusToCache();
        this.scheduleNextMarketStateRefresh(this.getNextMarketStateRefreshDelay(primaryState));
        return true;
      }

      this.logWarning("MARKET_STATE", "Twelve Data market_state returned no usable US exchange state");
    } catch (error) {
      this.logWarning("MARKET_STATE", "Failed to refresh Twelve Data market_state", error.message);
    }

    this.scheduleNextMarketStateRefresh(15 * 60 * 1000);
    return false;
  },

  getMarketSchedule: function(assetType) {
    var schedules = (this.config && this.config.marketHours) || {};
    return schedules[assetType] || null;
  },

  parseTimeToMinutes: function(timeStr) {
    if (!timeStr) {
      return null;
    }
    var parts = timeStr.split(":");
    if (parts.length < 2) {
      return null;
    }
    var hours = parseInt(parts[0], 10);
    var minutes = parseInt(parts[1], 10);
    if (Number.isNaN(hours) || Number.isNaN(minutes)) {
      return null;
    }
    return hours * 60 + minutes;
  },

  getZonedTimeParts: function(timezone) {
    var now = new Date();
    var formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    });

    var parts = formatter.formatToParts(now);
    var result = {};
    for (var i = 0; i < parts.length; i++) {
      result[parts[i].type] = parts[i].value;
    }

    var weekdayMap = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6
    };

    return {
      weekday: weekdayMap[result.weekday],
      dateKey: result.year + "-" + result.month + "-" + result.day,
      minutes: parseInt(result.hour, 10) * 60 + parseInt(result.minute, 10)
    };
  },

  isForexMarketOpen: function(schedule, zonedParts) {
    var sundayOpen = this.parseTimeToMinutes(schedule.sundayOpen);
    var fridayClose = this.parseTimeToMinutes(schedule.fridayClose);

    if (sundayOpen === null || fridayClose === null) {
      return true;
    }

    var day = zonedParts.weekday;
    var minutes = zonedParts.minutes;

    if (day === 6) {
      return false;
    }

    if (day === 0) {
      return minutes >= sundayOpen;
    }

    if (day === 5) {
      return minutes < fridayClose;
    }

    return true;
  },

  isWithinMarketWindow: function(schedule, zonedParts) {
    var openMinutes = this.parseTimeToMinutes(schedule.open);
    var closeMinutes = this.parseTimeToMinutes(schedule.close);

    if (openMinutes === null || closeMinutes === null) {
      return true;
    }

    var day = zonedParts.weekday;
    var minutes = zonedParts.minutes;

    var tradingDays = schedule.days || [1, 2, 3, 4, 5];
    if (tradingDays.indexOf(day) === -1) {
      return false;
    }

    return minutes >= openMinutes && minutes < closeMinutes;
  },

  shouldAllowPostClosePoll: function(assetType, schedule, zonedParts) {
    if (!schedule.postClosePoll) {
      return false;
    }

    var closeMinutes = this.parseTimeToMinutes(schedule.close);
    if (closeMinutes === null) {
      return false;
    }

    var day = zonedParts.weekday;
    var minutes = zonedParts.minutes;

    var tradingDays = schedule.days || [1, 2, 3, 4, 5];
    if (tradingDays.indexOf(day) === -1) {
      return false;
    }

    if (minutes < closeMinutes) {
      return false;
    }

    var lastKey = this.postClosePollByType[assetType];
    if (lastKey === zonedParts.dateKey) {
      return false;
    }

    this.postClosePollByType[assetType] = zonedParts.dateKey;
    return true;
  },

  canUpdateAssetType: function(assetType) {
    var cachedUSEquityStatus = this.getCachedUSEquityMarketOpen();
    if ((assetType === "stock" || assetType === "etf" || assetType === "mutual_fund") && cachedUSEquityStatus !== null) {
      return cachedUSEquityStatus;
    }

    var schedule = this.getMarketSchedule(assetType);

    if (!schedule || schedule.enabled === false) {
      return true;
    }

    var timezone = schedule.timezone || "America/New_York";
    var zonedParts = this.getZonedTimeParts(timezone);

    if (assetType === "forex") {
      return this.isForexMarketOpen(schedule, zonedParts);
    }

    if (this.isWithinMarketWindow(schedule, zonedParts)) {
      return true;
    }

    return this.shouldAllowPostClosePoll(assetType, schedule, zonedParts);
  },

  getMarketDecision: function(assetType, decisions) {
    if (decisions && Object.prototype.hasOwnProperty.call(decisions, assetType)) {
      return decisions[assetType];
    }
    var allowed = this.canUpdateAssetType(assetType);
    if (decisions) {
      decisions[assetType] = allowed;
    }
    return allowed;
  },

  logMarketStatus: function(assetType, message) {
    var now = Date.now();
    var lastLog = this.lastMarketStatusLog[assetType] || 0;
    if (now - lastLog > 5 * 60 * 1000) {
      this.log(message);
      this.lastMarketStatusLog[assetType] = now;
    }
  },

  applyMarketStatusToCache: function() {
    if (!fs.existsSync(this.dataPath)) {
      return;
    }

    try {
      var cacheData = fs.readFileSync(this.dataPath, "utf8");
      var cache = JSON.parse(cacheData);
      cache.marketStatus = this.getCurrentMarketStatus();
      cache.marketStatusFetchedAt = this.marketStateCache ? this.marketStateCache.fetchedAt : null;
      cache.marketStatusSource = this.marketStateCache ? this.marketStateCache.source : "schedule-fallback";
      fs.writeFileSync(this.dataPath, JSON.stringify(cache, null, 2));
      this.broadcastData(cache);
    } catch (error) {
      this.logWarning("MARKET_STATE", "Failed to apply refreshed market status to cache", error.message);
    }
  },

  getManualHoldingsModTime: function() {
    if (!fs.existsSync(this.manualHoldingsPath)) {
      return null;
    }
    try {
      var stats = fs.statSync(this.manualHoldingsPath);
      return stats.mtime.toISOString();
    } catch (error) {
      return null;
    }
  },

  syncIfStale: function() {
    var cache = this.loadExistingCache();

    if (!cache) {
      this.log("No cache file found, triggering holdings sync");
      this.syncHoldings();
      return;
    }

    try {
      if (!cache.lastUpdated) {
        this.log("No lastUpdated timestamp, triggering holdings sync");
        this.syncHoldings();
        return;
      }

      var currentModTime = this.getManualHoldingsModTime();
      var cachedModTime = cache.manualHoldingsModTime || null;

      if (currentModTime && currentModTime !== cachedModTime) {
        this.log("manual-holdings.json has changed, triggering sync");
        this.syncHoldings();
        return;
      }

      if (this.hasRecoverableMutualFundGaps(cache)) {
        this.log("Cache has recoverable mutual fund pricing gaps, triggering sync");
        this.syncHoldings();
        return;
      }

      var now = new Date();
      var lastUpdate = new Date(cache.lastUpdated);
      var ageHours = (now - lastUpdate) / (60 * 60 * 1000);

      if (ageHours > 24) {
        this.log("Holdings data is " + ageHours.toFixed(1) + " hours old (>24h), triggering sync");
        this.syncHoldings();
      } else {
        this.log("Holdings data is " + ageHours.toFixed(1) + " hours old, no sync needed");
      }
    } catch (error) {
      this.logError("SYNC_CHECK", "Failed to check cache staleness", error.message);
      this.syncHoldings();
    }
  },

  scheduleNextHoldingsSync: function() {
    var self = this;
    var now = new Date();
    var syncTime = this.config.holdingsSyncTime || "07:45";
    var timeParts = syncTime.split(":");
    var hours = parseInt(timeParts[0], 10);
    var minutes = parseInt(timeParts[1], 10);

    var nextSync = new Date(now);
    nextSync.setHours(hours, minutes, 0, 0);

    if (now >= nextSync) {
      nextSync.setDate(nextSync.getDate() + 1);
    }

    var msUntilSync = nextSync.getTime() - now.getTime();

    if (this.holdingsTimeout) {
      clearTimeout(this.holdingsTimeout);
    }

    this.log("Next holdings sync scheduled for " + nextSync.toLocaleString());

    this.holdingsTimeout = setTimeout(function() {
      self.syncHoldings();
      self.scheduleNextHoldingsSync();
    }, msUntilSync);
  },

  mergeHoldings: function(holdings) {
    var merged = {};

    for (var i = 0; i < holdings.length; i++) {
      var holding = holdings[i];
      var symbol = holding.symbol;
      var sources = holding.sources || (holding.source ? [holding.source] : []);
      var type = holding.type || "crypto";
      var mergeKey = symbol + ":" + type;

      var quantity = holding.quantity || 0;
      var costBasis = holding.costBasis || 0;
      var openPnl = holding.openPnl || 0;
      var manualPrice = typeof holding.manualPrice === "number" ? holding.manualPrice : null;
      var manualChange24h = typeof holding.manualChange24h === "number" ? holding.manualChange24h : null;

      if (merged[mergeKey]) {
        var existing = merged[mergeKey];
        var totalCostBasis = existing.costBasis + costBasis;
        var totalQuantity = existing.quantity + quantity;
        existing.quantity = totalQuantity;
        existing.costBasis = totalCostBasis;
        existing.openPnl = (existing.openPnl || 0) + openPnl;
        existing.sources = existing.sources.concat(sources);
        if (existing.manualPrice === null && manualPrice !== null) {
          existing.manualPrice = manualPrice;
        }
        if (existing.manualChange24h === null && manualChange24h !== null) {
          existing.manualChange24h = manualChange24h;
        }
      } else {
        merged[mergeKey] = {
          symbol: symbol,
          quantity: quantity,
          type: type,
          sources: sources.slice(),
          costBasis: costBasis,
          openPnl: openPnl,
          manualPrice: manualPrice,
          manualChange24h: manualChange24h
        };
      }
    }

    var result = [];
    for (var key in merged) {
      if (merged.hasOwnProperty(key)) {
        result.push(merged[key]);
      }
    }

    return result;
  },

  applyManualPriceOverride: function(holding) {
    if (typeof holding.manualPrice !== "number") {
      return false;
    }

    holding.price = holding.manualPrice * this.conversionRate;
    holding.change24h = typeof holding.manualChange24h === "number" ? holding.manualChange24h : 0;
    holding.value = holding.quantity * holding.price;
    return true;
  },

  loadManualData: function() {
    var result = {
      holdings: [],
      forex: []
    };

    if (!fs.existsSync(this.manualHoldingsPath)) {
      return result;
    }

    try {
      var manualData = fs.readFileSync(this.manualHoldingsPath, "utf8");
      var parsed = JSON.parse(manualData);

      if (parsed.holdings && Array.isArray(parsed.holdings)) {
        result.holdings = parsed.holdings;
      }

      if (parsed.forex && Array.isArray(parsed.forex)) {
        result.forex = parsed.forex;
      }

      this.log("Loaded " + result.holdings.length + " manual holdings, " + result.forex.length + " forex pairs");
    } catch (error) {
      this.logError("MANUAL_HOLDINGS", "Failed to load manual holdings", error.message);
    }

    return result;
  },

  fetchForexRates: async function(forexPairs) {
    var self = this;
    var rates = [];

    if (!this.providers.twelvedata) {
      this.log("TwelveData provider not available for forex");
      return rates;
    }

    for (var i = 0; i < forexPairs.length; i++) {
      var pair = forexPairs[i].pair;

      try {
        var rateData = await this.providers.twelvedata.fetchForexRate(pair);
        rates.push({
          pair: pair,
          rate: rateData.rate,
          change24h: rateData.change24h || 0,
          timestamp: rateData.timestamp
        });

        var parts = pair.split("/");
        if (parts.length === 2) {
          var inversePair = parts[1] + "/" + parts[0];
          var inverseRate = 1 / rateData.rate;
          var inverseChange = rateData.change24h ? -rateData.change24h : 0;
          rates.push({
            pair: inversePair,
            rate: inverseRate,
            change24h: inverseChange,
            timestamp: rateData.timestamp,
            isInverse: true
          });
        }
      } catch (error) {
        this.logError("FOREX", "Failed to fetch rate for " + pair, error.message);
        rates.push({
          pair: pair,
          rate: 0,
          change24h: 0,
          error: true
        });
      }
    }

    return rates;
  },

  buildCryptoForex: function(holdings) {
    var cryptoAsForex = this.config.cryptoAsForex || [];
    var result = [];
    var currency = this.config.currency || "USD";

    for (var i = 0; i < holdings.length; i++) {
      var h = holdings[i];
      if (h.type === "crypto" && cryptoAsForex.indexOf(h.symbol) !== -1) {
        result.push({
          pair: h.symbol + "/" + currency,
          rate: h.price || 0,
          change24h: h.change24h || 0,
          isCrypto: true
        });
      }
    }

    return result;
  },

  calculateValuesByType: function(holdings) {
    var cryptoAsForex = this.config.cryptoAsForex || [];
    var totalValue = 0;
    var cryptoValue = 0;
    var traditionalValue = 0;

    for (var i = 0; i < holdings.length; i++) {
      var h = holdings[i];
      var value = h.value || 0;

      if (h.type === "crypto" && cryptoAsForex.indexOf(h.symbol) !== -1) {
        continue;
      }

      totalValue += value;

      if (h.type === "crypto") {
        cryptoValue += value;
      } else {
        traditionalValue += value;
      }
    }

    return {
      totalValue: totalValue,
      cryptoValue: cryptoValue,
      traditionalValue: traditionalValue
    };
  },

  recordSnapshot: function(holdings, isDaily) {
    if (!this.ensureHistoryManager()) {
      return;
    }

    var values = this.calculateValuesByType(holdings);

    this.historyManager.addHourlySnapshot(
      values.totalValue,
      values.cryptoValue,
      values.traditionalValue
    );

    if (isDaily) {
      this.historyManager.addDailySnapshot(
        values.totalValue,
        values.cryptoValue,
        values.traditionalValue,
        holdings
      );
    }

    this.sendHistoryData();
  },

  sendHistoryData: function() {
    if (!this.ensureHistoryManager()) {
      return;
    }

    var instanceIds = this.getInstanceIds();
    for (var i = 0; i < instanceIds.length; i++) {
      if (this.instanceHasChartsEnabled(instanceIds[i])) {
        this.sendHistoryDataForInstance(instanceIds[i]);
      }
    }
  },

  sendHistoryDataForInstance: function(identifier, period) {
    if (!this.ensureHistoryManager()) {
      this.pendingHistoryRequests.push({
        identifier: identifier,
        period: period
      });
      this.log("Deferring history send until initialization completes");
      return;
    }

    if (!identifier || !this.instances[identifier] || !this.instanceHasChartsEnabled(identifier)) {
      return;
    }

    var instance = this.instances[identifier];
    var selectedPeriod = period || instance.selectedPeriod || instance.config.chartPeriod || this.config.chartPeriod || "1M";
    instance.selectedPeriod = selectedPeriod;

    var data = this.historyManager.getChartData(selectedPeriod);
    this.log("Sending " + data.length + " history data points for " + identifier + " period: " + selectedPeriod);
    this.sendSocketNotification("MMM-FINTECH_HISTORY", {
      identifier: identifier,
      data: data,
      period: selectedPeriod
    });
  },

  syncHoldings: async function() {
    if (this.isSyncingHoldings) {
      this.log("Holdings sync already in progress, skipping duplicate request");
      return;
    }

    this.isSyncingHoldings = true;
    this.log("Starting holdings sync...");
    this.invalidSymbols = [];
    this.rateLimitedSymbols = [];
    this.snaptradeAuthError = false;
    this.snaptradeTimeoutError = false;
    var existingCache = this.loadExistingCache();
    var cachedHoldings = this.buildHoldingLookup(existingCache && existingCache.holdings);

    try {
      await this.fetchConversionRate();

      var apiHoldings = [];

      if (this.providers.snaptrade) {
        try {
          var snaptradeHoldings = await this.providers.snaptrade.fetchHoldings();
          apiHoldings = apiHoldings.concat(snaptradeHoldings);
          this.log("Fetched " + snaptradeHoldings.length + " holdings from SnapTrade");
        } catch (error) {
          var statusCode = error.response && error.response.status;
          var isAuthError = statusCode === 401 || statusCode === 403 ||
            (error.message && (error.message.indexOf("401") !== -1 || error.message.indexOf("403") !== -1));
          var isTimeout = error.message && (error.message.indexOf("Timeout") !== -1 || error.message.indexOf("retries exhausted") !== -1);

          if (isAuthError) {
            this.snaptradeAuthError = true;
            this.logError("SNAPTRADE_AUTH", "SnapTrade connection expired or unauthorized", "Run 'node snaptrade-connect.js' to reconnect");
          } else if (isTimeout) {
            this.snaptradeTimeoutError = true;
            this.logError("SNAPTRADE_TIMEOUT", "SnapTrade API timeout after retries", error.message);
          } else {
            this.logError("SNAPTRADE", "Failed to fetch holdings", error.message);
          }
        }
      }

      if (this.providers.coinbase && !this.providers.snaptrade) {
        try {
          var coinbaseHoldings = await this.providers.coinbase.fetchHoldings();
          apiHoldings = apiHoldings.concat(coinbaseHoldings);
          this.log("Fetched " + coinbaseHoldings.length + " holdings from Coinbase");
        } catch (error) {
          this.logError("COINBASE", "Failed to fetch holdings", error.message);
        }
      }

      var manualData = this.loadManualData();
      var combinedHoldings = apiHoldings.concat(manualData.holdings);
      var allHoldings = this.mergeHoldings(combinedHoldings);
      this.log("Merged into " + allHoldings.length + " unique holdings");

      var usedEODHDForMutualFunds = false;

      for (var i = 0; i < allHoldings.length; i++) {
        var holding = allHoldings[i];
        var assetType = holding.type || "crypto";

        if (assetType === "cash") {
          holding.price = 1.0 * this.conversionRate;
          holding.change24h = 0;
          holding.value = holding.quantity * holding.price;
          continue;
        }

        if (this.applyManualPriceOverride(holding)) {
          continue;
        }

        var provider = this.getProviderForSymbol(holding);
        var cachedHolding = cachedHoldings[this.getHoldingCacheKey(holding.symbol, holding.type)];

        if (!provider) {
          if (this.restoreCachedHoldingValue(holding, cachedHolding, "no provider available")) {
            continue;
          }
          this.logError("PROVIDER", "No provider available for " + holding.symbol + " (type: " + holding.type + ")");
          holding.price = 0;
          holding.change24h = 0;
          holding.value = 0;
          continue;
        }

        try {
          var priceData = await provider.fetchPrice(holding.symbol);
          holding.price = priceData.price * this.conversionRate;
          holding.change24h = priceData.change24h;
          holding.value = holding.quantity * holding.price;
          if (provider === this.providers.eodhd && assetType === "mutual_fund") {
            usedEODHDForMutualFunds = true;
          }
        } catch (error) {
          if (this.restoreCachedHoldingValue(holding, cachedHolding, error.code || error.message || "price fetch failed")) {
            continue;
          }
          if (error.code === "INVALID_SYMBOL") {
            if (this.invalidSymbols.indexOf(holding.symbol) === -1) {
              this.invalidSymbols.push(holding.symbol);
            }
            this.logError("INVALID_SYMBOL", "Invalid or unavailable symbol", holding.symbol);
          } else if (error.code === "RATE_LIMIT") {
            if (this.rateLimitedSymbols.indexOf(holding.symbol) === -1) {
              this.rateLimitedSymbols.push(holding.symbol);
            }
            this.logError("RATE_LIMIT", "Rate limit exceeded for symbol", holding.symbol);
          } else {
            this.logError("PRICE_FETCH", "Failed to fetch price for " + holding.symbol, error.message);
          }
          holding.price = 0;
          holding.change24h = 0;
          holding.value = 0;
        }
      }

      var forexRates = [];
      if (manualData.forex.length > 0) {
        forexRates = await this.fetchForexRates(manualData.forex);
      }

      var cryptoForex = this.buildCryptoForex(allHoldings);

      var totalValue = 0;
      var totalCostBasis = 0;
      var gainLossComparableValue = 0;
      var cryptoAsForex = this.config.cryptoAsForex || [];
      for (var j = 0; j < allHoldings.length; j++) {
        var h = allHoldings[j];

        if (h.costBasis > 0 && h.value > 0) {
          h.gainLossPercent = ((h.value - h.costBasis) / h.costBasis) * 100;
          gainLossComparableValue += h.value;
          totalCostBasis += h.costBasis;
        } else {
          h.gainLossPercent = null;
        }

        if (h.type === "crypto" && cryptoAsForex.indexOf(h.symbol) !== -1) {
          continue;
        }
        totalValue += h.value;
      }

      var totalGainLossPercent = null;
      if (totalCostBasis > 0) {
        totalGainLossPercent = ((gainLossComparableValue - totalCostBasis) / totalCostBasis) * 100;
      }

      var cache = {
        holdings: allHoldings,
        forex: forexRates,
        cryptoForex: cryptoForex,
        totalValue: totalValue,
        totalCostBasis: totalCostBasis,
        totalGainLossPercent: totalGainLossPercent,
        totalChange24h: this.calculateTotalChange24h(allHoldings, totalValue, this.config.cryptoAsForex),
        marketStatus: this.getCurrentMarketStatus(),
        conversionRate: this.conversionRate,
        currency: this.config.currency || "USD",
        lastUpdated: new Date().toISOString(),
        lastPriceUpdate: new Date().toISOString(),
        lastCryptoPriceUpdate: new Date().toISOString(),
        lastStockPriceUpdate: new Date().toISOString(),
        lastMutualFundPriceUpdate: usedEODHDForMutualFunds ? new Date().toISOString() : null,
        manualHoldingsModTime: this.getManualHoldingsModTime(),
        hasError: this.lastError !== null,
        invalidSymbols: this.invalidSymbols,
        rateLimitedSymbols: this.rateLimitedSymbols,
        snaptradeAuthError: this.snaptradeAuthError,
        snaptradeTimeoutError: this.snaptradeTimeoutError
      };

      fs.writeFileSync(this.dataPath, JSON.stringify(cache, null, 2));
      this.log("Cache updated with " + allHoldings.length + " holdings and " + forexRates.length + " forex rates");

      this.recordSnapshot(allHoldings, true);

      this.clearError();
      this.broadcastData(cache);

    } catch (error) {
      this.logError("SYNC", "Holdings sync failed", error.message);
      this.sendSocketNotification("MMM-FINTECH_ERROR", { hasError: true });
    } finally {
      this.isSyncingHoldings = false;
    }
  },

  updatePricesByType: async function(updateType) {
    var self = this;
    var isCrypto = updateType === "crypto";
    var typeLabel = isCrypto ? "crypto" : "stock/ETF/forex";
    this.log("Updating " + typeLabel + " prices...");

    if (!fs.existsSync(this.dataPath)) {
      this.log("No cache file found, skipping price update");
      return;
    }

    try {
      await this.fetchConversionRate();

      var cacheData = fs.readFileSync(this.dataPath, "utf8");
      var cache = JSON.parse(cacheData);
      var updatedCount = 0;
      var skippedCount = 0;
      var attemptedSymbols = {};
      var priorInvalidSymbols = Array.isArray(cache.invalidSymbols) ? cache.invalidSymbols.slice() : [];
      var priorRateLimitedSymbols = Array.isArray(cache.rateLimitedSymbols) ? cache.rateLimitedSymbols.slice() : [];
      var currentInvalidSymbols = [];
      var currentRateLimitedSymbols = [];

      var marketDecisions = {};

      for (var i = 0; i < cache.holdings.length; i++) {
        var holding = cache.holdings[i];
        var holdingType = holding.type || "crypto";
        var isHoldingCrypto = holdingType === "crypto";
        var cachedHolding = holding;

        if (isCrypto !== isHoldingCrypto) {
          continue;
        }

        if (!isCrypto && !this.getMarketDecision(holdingType, marketDecisions)) {
          skippedCount++;
          continue;
        }

        attemptedSymbols[holding.symbol] = true;

        if (this.applyManualPriceOverride(holding)) {
          updatedCount++;
          continue;
        }

        if (!isCrypto && !this.shouldRefreshEODHDMutualFund(holding, cache)) {
          skippedCount++;
          continue;
        }

        var provider = this.getProviderForSymbol(holding);

        if (!provider) {
          this.restoreCachedHoldingValue(holding, cachedHolding, "no provider available during price update");
          continue;
        }

        try {
          var priceData = await provider.fetchPrice(holding.symbol);
          holding.price = priceData.price * this.conversionRate;
          holding.change24h = priceData.change24h;
          holding.value = holding.quantity * holding.price;
          if (provider === this.providers.eodhd && holdingType === "mutual_fund") {
            cache.lastMutualFundPriceUpdate = new Date().toISOString();
          }
          updatedCount++;
        } catch (error) {
          if (this.restoreCachedHoldingValue(holding, cachedHolding, error.code || error.message || "price update failed")) {
            continue;
          }
          if (error.code === "INVALID_SYMBOL") {
            if (currentInvalidSymbols.indexOf(holding.symbol) === -1) {
              currentInvalidSymbols.push(holding.symbol);
            }
            this.logError("INVALID_SYMBOL", "Invalid or unavailable symbol", holding.symbol);
          } else if (error.code === "RATE_LIMIT") {
            if (currentRateLimitedSymbols.indexOf(holding.symbol) === -1) {
              currentRateLimitedSymbols.push(holding.symbol);
            }
            this.logError("RATE_LIMIT", "Rate limit exceeded for symbol", holding.symbol);
          } else {
            this.logError("PRICE_UPDATE", "Failed to update price for " + holding.symbol, error.message);
          }
        }
      }

      this.invalidSymbols = priorInvalidSymbols.filter(function(symbol) {
        return !attemptedSymbols[symbol];
      }).concat(currentInvalidSymbols);
      this.rateLimitedSymbols = priorRateLimitedSymbols.filter(function(symbol) {
        return !attemptedSymbols[symbol];
      }).concat(currentRateLimitedSymbols);

      if (!isCrypto) {
        var manualData = this.loadManualData();
        if (manualData.forex.length > 0) {
          if (this.getMarketDecision("forex", marketDecisions)) {
            cache.forex = await this.fetchForexRates(manualData.forex);
          } else {
            this.logMarketStatus("forex", "Forex market closed, skipping forex rate refresh");
          }
        }
      }

      for (var assetType in marketDecisions) {
        if (!marketDecisions[assetType]) {
          this.logMarketStatus(assetType, "Market closed for " + assetType + ", skipped price refresh");
        }
      }

      cache.cryptoForex = this.buildCryptoForex(cache.holdings);

      var totalValue = 0;
      var totalCostBasis = 0;
      var gainLossComparableValue = 0;
      var cryptoAsForex = this.config.cryptoAsForex || [];
      for (var j = 0; j < cache.holdings.length; j++) {
        var h = cache.holdings[j];

        if (h.costBasis > 0 && h.value > 0) {
          h.gainLossPercent = ((h.value - h.costBasis) / h.costBasis) * 100;
          gainLossComparableValue += h.value;
          totalCostBasis += h.costBasis;
        } else {
          h.gainLossPercent = null;
        }

        if (h.type === "crypto" && cryptoAsForex.indexOf(h.symbol) !== -1) {
          continue;
        }
        totalValue += h.value;
      }

      var totalGainLossPercent = null;
      if (totalCostBasis > 0) {
        totalGainLossPercent = ((gainLossComparableValue - totalCostBasis) / totalCostBasis) * 100;
      }

      cache.totalValue = totalValue;
      cache.totalCostBasis = totalCostBasis;
      cache.totalGainLossPercent = totalGainLossPercent;
      cache.totalChange24h = this.calculateTotalChange24h(cache.holdings, totalValue, this.config.cryptoAsForex);
      cache.marketStatus = this.getCurrentMarketStatus();
      cache.conversionRate = this.conversionRate;
      cache.currency = this.config.currency || "USD";
      cache.lastPriceUpdate = new Date().toISOString();

      if (isCrypto) {
        cache.lastCryptoPriceUpdate = new Date().toISOString();
      } else {
        cache.lastStockPriceUpdate = new Date().toISOString();
      }

      cache.hasError = this.lastError !== null;
      cache.invalidSymbols = this.invalidSymbols;
      cache.rateLimitedSymbols = this.rateLimitedSymbols;

      fs.writeFileSync(this.dataPath, JSON.stringify(cache, null, 2));
      if (skippedCount > 0) {
        this.log("Updated " + updatedCount + " " + typeLabel + " prices, skipped " + skippedCount + " (market closed)");
      } else {
        this.log("Updated " + updatedCount + " " + typeLabel + " prices");
      }

      this.recordSnapshot(cache.holdings, false);

      this.clearError();
      this.broadcastData(cache);

    } catch (error) {
      this.logError("PRICE_UPDATE", "Price update failed", error.message);
      this.sendSocketNotification("MMM-FINTECH_ERROR", { hasError: true });
    }
  },

  loadCachedData: function(identifier) {
    if (fs.existsSync(this.dataPath)) {
      try {
        var data = fs.readFileSync(this.dataPath, "utf8");
        var cache = JSON.parse(data);
        cache.marketStatus = this.getCurrentMarketStatus();
        cache.marketStatusFetchedAt = this.marketStateCache ? this.marketStateCache.fetchedAt : null;
        cache.marketStatusSource = this.marketStateCache ? this.marketStateCache.source : "schedule-fallback";
        this.log("Loaded cached data");
        if (identifier) {
          this.sendDataToInstance(identifier, cache);
        } else {
          this.broadcastData(cache);
        }
      } catch (error) {
        this.logError("CACHE", "Failed to load cache", error.message);
      }
    } else {
      this.log("No cache file found");
    }

    if (identifier) {
      this.sendHistoryDataForInstance(identifier);
    } else {
      this.sendHistoryData();
    }
  }
});
