import { readThreadsConfig } from "./config.js";
import { createThreadsGraph } from "./threadsGraph.js";
import { createThreadsAuth } from "./threadsAuth.js";

// Production wiring for Threads, shared by the Meta OAuth routes and the
// social publishing jobs: one Graph client and one auth service per process.
// Config is read from process.env on every call, so a renewed token (which
// aqua-env applies to process.env) is used at once.

let instance = null;

export const threadsServices = async () => {
  if (instance) return instance;
  const [{ default: Connection }, { aquaEnvStore }] = await Promise.all([
    import("../../models/social/socialConnection.js"),
    import("../../services/aquaEnv.js"),
  ]);
  const getConfig = () => readThreadsConfig();
  const graph = createThreadsGraph({ getConfig });
  const auth = createThreadsAuth({
    getConfig,
    graph,
    Connection,
    envStore: aquaEnvStore,
  });
  instance = { getConfig, graph, auth };
  return instance;
};

// Scheduled job "social-threads-token": verify a token nobody checked yet,
// then renew it when it is close to expiry.
export const runThreadsTokenJob = async () => {
  const { auth } = await threadsServices();
  const verified = await auth.verifyIfNeeded().catch((error) => ({
    checked: false,
    error: error?.code || "verify_failed",
  }));
  const renewal = await auth.renew().catch((error) => ({
    renewed: false,
    reason: error?.code || "renew_failed",
  }));
  return { verified, renewal };
};
