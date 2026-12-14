import "./upstreamTls";
import { app } from "./app";
import { PORT, HOST, DATA_DIR } from "./config";
import { startJobs } from "./jobs";
import { restoreLoopbackListeners } from "./oauth";

const displayHost = HOST === "0.0.0.0" || HOST === "::" ? "localhost" : HOST;
console.log(`[9deep-seek] gateway listening on http://${displayHost}:${PORT}`);
console.log(`[9deep-seek] data dir: ${DATA_DIR}`);

startJobs();
restoreLoopbackListeners();

export default {
  port: PORT,
  hostname: HOST,
  idleTimeout: 120,
  fetch: app.fetch,
};
