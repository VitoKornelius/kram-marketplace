import { app, logger } from "./app.js";
import { config } from "./config.js";
import { db } from "./db.js";
import { startCheckoutSweep, stopCheckoutSweep } from "./checkout/expiry.js";
const server = app.listen(config.PORT, "0.0.0.0", () => logger.info({ port: config.PORT }, "Marketplace API started"));
startCheckoutSweep(() => logger.error({ code: "CHECKOUT_EXPIRY_SWEEP_FAILED" }, "Checkout expiry sweep failed"));
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  const sweepStopped = stopCheckoutSweep().catch(() => logger.error({ code: "CHECKOUT_EXPIRY_STOP_FAILED" }, "Checkout expiry shutdown failed"));
  server.close(() => { void sweepStopped.then(() => db.$disconnect()).finally(() => process.exit(0)); });
  setTimeout(() => process.exit(1), 10000).unref();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
