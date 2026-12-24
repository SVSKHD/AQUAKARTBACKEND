import { readYoutubeConfig } from "./config.js";
import { createYoutubeApi } from "./api.js";
import { createYoutubeAuth } from "./auth.js";

// Production wiring for YouTube, shared by the OAuth routes and the social
// publishing job: one API client and one auth service per process (the
// access token is cached in it). Config is read from process.env on every
// call, so a new refresh token saved by Connect YouTube is used at once.

let instance = null;

export const youtubeServices = async () => {
  if (instance) return instance;
  const [{ default: Connection }, { default: State }, { aquaEnvStore }] =
    await Promise.all([
      import("../../models/social/socialConnection.js"),
      import("../../models/social/metaOAuthState.js"),
      import("../../services/aquaEnv.js"),
    ]);
  const getConfig = () => readYoutubeConfig();
  const api = createYoutubeApi({ getConfig });
  const auth = createYoutubeAuth({
    getConfig,
    api,
    Connection,
    State,
    envStore: aquaEnvStore,
  });
  instance = { getConfig, api, auth };
  return instance;
};
