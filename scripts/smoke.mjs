// Smoke test: start the MCP stdio server, perform the MCP initialize
// handshake, and verify the server identity. Exits 0 on success, non-zero on
// any failure or timeout.
// Starts the server with dummy credentials so it boots on credential-less CI;
// no network happens during this smoke test.
import { startServer } from "./lib/stdio-client.mjs";

let server;
function fail(msg) {
  console.error(`smoke: FAIL: ${msg}`);
  server?.child.kill("SIGKILL");
  process.exit(1);
}

try {
  server = await startServer({
    env: {
      ...process.env,
      CLOUDFLARE_API_TOKEN: "smoke-test-token",
      CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
    },
  });

  // Arrange: initialize handshake.
  const init = await server.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "smoke-test", version: "0.0.0" },
  });
  const result = init.result;
  // 2025-11-25 is the MCP SDK's LATEST_PROTOCOL_VERSION (verified in
  // @modelcontextprotocol/sdk dist/esm/types.js); revisit on SDK upgrades.
  if (!result || !result.serverInfo || result.protocolVersion !== "2025-11-25") {
    fail(`initialize result missing serverInfo or wrong protocolVersion (expected 2025-11-25): ${JSON.stringify(init).slice(0, 300)}`);
  }
  if (result.serverInfo.name !== "decisions-judge-mcp") {
    fail(`unexpected server name: ${result.serverInfo.name}`);
  }
  console.log(`smoke: initialize OK (server ${result.serverInfo.name}@${result.serverInfo.version}, protocol ${result.protocolVersion})`);

  // Assert: graceful shutdown; exit 0 only once the server exited 0.
  const exitCode = await server.close();
  if (exitCode !== 0) fail(`server exited with code ${exitCode}`);
  process.exit(0);
} catch (err) {
  fail(err.message);
}
