import { pathToFileURL } from "node:url";
import { createCoreRuntime } from "../src/core-server.js";

export { createCoreRuntime, createCoreServer } from "../src/core-server.js";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runtime = await createCoreRuntime();
  const port = Number(process.env.SYDEAR_CORE_PORT || process.env.PORT || 8080);
  const host = process.env.SYDEAR_CORE_HOST || "127.0.0.1";
  runtime.server.listen(port, host, () => {
    console.log(`SYDEAR Agent core: http://${host}:${port} (${runtime.authMode})`);
  });
  const shutdown = async () => {
    try { await runtime.close(); }
    catch { /* already closing */ }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
