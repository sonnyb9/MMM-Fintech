"use strict";

const { createClient, parseArgs } = require("./lib/snaptrade-local");

function printHelp() {
  console.log("Usage: node list-recent-orders.js [--account-id UUID | --account-name TEXT | --all-accounts] [--include-pending] [--json] [--module-root /path/to/MMM-Fintech]");
  console.log("");
  console.log("Lists SnapTrade recent orders from the last 24 hours.");
  console.log("Note: this endpoint may incur real-time SnapTrade charges depending on your plan.");
}

function selectAccounts(accounts, args) {
  if (args["all-accounts"]) {
    return accounts;
  }

  if (args["account-id"]) {
    return accounts.filter(function(account) {
      return account.id === args["account-id"];
    });
  }

  if (args["account-name"]) {
    const needle = String(args["account-name"]).toLowerCase();
    return accounts.filter(function(account) {
      return String(account.name || "").toLowerCase().indexOf(needle) !== -1;
    });
  }

  if (accounts.length === 1) {
    return accounts;
  }

  return [];
}

function formatOrder(order) {
  return {
    symbol: order.universal_symbol || order.symbol || order.option_symbol || order.ticker || "unknown",
    side: order.action || order.side || order.order_side || "unknown",
    status: order.status || order.state || "unknown",
    placedAt: order.time_placed || order.placed_date || order.created_date || order.timestamp || "unknown",
    filled: order.units || order.filled_units || order.quantity || order.filled_quantity || "unknown",
    raw: order,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const { client, credentials, moduleRoot } = createClient(args["module-root"]);
  const accountsResponse = await client.accountInformation.listUserAccounts({
    userId: credentials.userId,
    userSecret: credentials.userSecret,
  });
  const accounts = Array.isArray(accountsResponse.data) ? accountsResponse.data : [];
  const selectedAccounts = selectAccounts(accounts, args);

  if (selectedAccounts.length === 0) {
    console.log("No account selected.");
    console.log("Available accounts:");
    accounts.forEach(function(account) {
      console.log("- " + account.name + " | id=" + account.id + " | institution=" + (account.institution_name || "unknown"));
    });
    console.log("");
    console.log("Re-run with --account-id, --account-name, or --all-accounts.");
    process.exit(2);
  }

  const onlyExecuted = !args["include-pending"];
  const results = [];

  for (let i = 0; i < selectedAccounts.length; i += 1) {
    const account = selectedAccounts[i];
    const response = await client.experimentalEndpoints.getUserAccountRecentOrdersV2({
      userId: credentials.userId,
      userSecret: credentials.userSecret,
      accountId: account.id,
      onlyExecuted,
    });
    const orders = Array.isArray(response.data) ? response.data : (response.data && response.data.orders) || [];
    results.push({
      account: {
        id: account.id,
        name: account.name || "Unknown",
        institution: account.institution_name || "Unknown",
      },
      orders: orders.map(formatOrder),
    });
  }

  if (args.json) {
    console.log(JSON.stringify({
      moduleRoot,
      onlyExecuted,
      accounts: results,
    }, null, 2));
    return;
  }

  console.log("Module root: " + moduleRoot);
  console.log("Order mode: " + (onlyExecuted ? "executed-only" : "including pending"));
  console.log("");

  results.forEach(function(result) {
    console.log(result.account.name + " (" + result.account.institution + ")");
    console.log("Account ID: " + result.account.id);
    if (result.orders.length === 0) {
      console.log("No matching recent orders in the last 24 hours.");
      console.log("");
      return;
    }

    result.orders.forEach(function(order, index) {
      console.log(
        (index + 1) + ". " +
        order.symbol +
        " | side=" + order.side +
        " | status=" + order.status +
        " | qty=" + order.filled +
        " | placed=" + order.placedAt
      );
    });
    console.log("");
  });
}

main().catch(function(error) {
  console.error("Failed to list recent orders:", error.message);
  if (error.response) {
    console.error("Status:", error.response.status);
    if (error.response.data) {
      console.error("Response:", JSON.stringify(error.response.data, null, 2));
    }
  }
  process.exit(1);
});
