import { startServer, repairOrderIndexes, initRealtime } from "./shared";
import app from "./app";
import config from "./config/env";
import { onDeliveryDatabaseReady } from "./modules/delivery";

startServer(app, {
  name: "Blinkit-Backend",
  port: config.PORT,
  mongoUri: config.MONGO_URI,
  nodeEnv: config.NODE_ENV,
  onServerCreated: (server) =>
    initRealtime(server, { corsOrigins: config.CORS_ORIGINS, tag: "[Blinkit-Backend]" }),
  onDatabaseReady: async () => {
    await repairOrderIndexes();
    await onDeliveryDatabaseReady();
  },
});
