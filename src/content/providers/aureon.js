import { createAureonMusic } from "../../social/audio/aureonMusic.js";
import { testResult } from "./result.js";

// "Test" for Aureon Music: GET /health and one page of commercially cleared
// tracks (for the count). Read-only; nothing is rendered or paid for.
export const aureonStatus = async (client) => {
  const setup = await client.configured();
  if (!setup.configured)
    return {
      ...setup,
      ok: false,
      code: "NOT_CONFIGURED",
      message:
        "Not configured: set the Aureon Music base URL and API key first",
    };
  try {
    const health = await client.health();
    const page = await client.tracks({
      commercial_only: true,
      page: 1,
      page_size: 1,
    });
    const ok = health?.status === "ok" && health?.enabled !== false;
    return {
      ...setup,
      ok,
      code: ok ? "OK" : "DEGRADED",
      status: health?.status || null,
      enabled: health?.enabled ?? null,
      worker: health?.worker ?? null,
      queue: health?.queue ?? null,
      trackCount: Number.isFinite(page?.total) ? page.total : null,
      message: ok
        ? `Connected; ${page?.total ?? 0} commercially cleared tracks`
        : `Aureon Music answered but is ${health?.status || "not ready"}`,
    };
  } catch (error) {
    return {
      ...setup,
      ok: false,
      code: error?.code || "NETWORK",
      aureonCode: error?.aureonCode || null,
      httpStatus: error?.status || null,
      message: error?.message || "Aureon Music couldn't be reached",
    };
  }
};

export const testAureon = async ({ getSecret, fetchImpl }) => {
  const startedAt = Date.now();
  const status = await aureonStatus(
    createAureonMusic({
      getSecret,
      ...(fetchImpl ? { fetchImpl } : {}),
    }),
  );
  return testResult("aureon", startedAt, status.ok, status.message, {
    code: status.code,
    ...(status.httpStatus ? { status: status.httpStatus } : {}),
  });
};
