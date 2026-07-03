"use strict";

const { createClient, maskValue, parseArgs } = require("./lib/snaptrade-local");

function printHelp() {
  console.log("Usage: node list-trade-detection-subscriptions.js [--json] [--module-root /path/to/MMM-Fintech]");
  console.log("");
  console.log("Lists active SnapTrade Trade Detection subscriptions for the configured client ID.");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const { client, moduleRoot, credentials } = createClient(args["module-root"]);
  const response = await client.experimentalEndpoints.listSubscriptions();
  const subscriptions = Array.isArray(response.data) ? response.data : [];

  if (args.json) {
    console.log(JSON.stringify({
      moduleRoot,
      clientId: maskValue(credentials.clientId),
      count: subscriptions.length,
      subscriptions,
    }, null, 2));
    return;
  }

  console.log("Module root: " + moduleRoot);
  console.log("Client ID: " + maskValue(credentials.clientId));
  console.log("Active subscriptions: " + subscriptions.length);

  if (subscriptions.length === 0) {
    console.log("No active Trade Detection subscriptions found.");
    return;
  }

  console.log("");
  subscriptions.forEach(function(subscription, index) {
    const accountId = subscription.account_id || subscription.accountId || subscription.brokerage_account_id || "unknown";
    const interval = subscription.check_interval_seconds || subscription.checkIntervalSeconds || "unknown";
    const status = subscription.status || "unknown";
    console.log((index + 1) + ". account=" + accountId + " interval=" + interval + "s status=" + status);
  });
}

main().catch(function(error) {
  console.error("Failed to list Trade Detection subscriptions:", error.message);
  if (error.response) {
    console.error("Status:", error.response.status);
    if (error.response.data) {
      console.error("Response:", JSON.stringify(error.response.data, null, 2));
    }
  }
  process.exit(1);
});
