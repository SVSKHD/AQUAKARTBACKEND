import {
  AquaEnvError,
  RESTART_NOTE,
  aquaEnvStore,
} from "../../services/aquaEnv.js";
import { writeAudit } from "../../services/audit.js";

// CRM management of runtime configuration (collection "aqua-env"). Secret
// values are masked in every response except reveal, which needs the staff
// member's password again; the audit log records key names and flags only,
// never values.
const REVEAL_MAX_FAILURES = 5;
const REVEAL_WINDOW_MS = 15 * 60 * 1000;

const defaultVerifyPassword = async (user, password) =>
  typeof user?.validatePassword === "function"
    ? user.validatePassword(password)
    : false;

export const createAquaEnvController = ({
  store = aquaEnvStore,
  audit = writeAudit,
  verifyPassword = defaultVerifyPassword,
  now = () => Date.now(),
} = {}) => {
  // Wrong passwords per staff member: { count, since }.
  const failures = new Map();
  const lockedOut = (id) => {
    const entry = failures.get(id);
    if (!entry) return false;
    if (now() - entry.since > REVEAL_WINDOW_MS) {
      failures.delete(id);
      return false;
    }
    return entry.count >= REVEAL_MAX_FAILURES;
  };
  const noteFailure = (id) => {
    const entry = failures.get(id);
    if (!entry || now() - entry.since > REVEAL_WINDOW_MS)
      failures.set(id, { count: 1, since: now() });
    else entry.count += 1;
  };

  const fail = (res, error) => {
    if (error instanceof AquaEnvError)
      return res.status(error.status).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    if (error?.code === 11000)
      return res.status(409).json({
        success: false,
        code: "CONFLICT",
        message: "The variable was created at the same time; retry.",
      });
    console.error("aqua-env request failed:", error?.message);
    return res.status(500).json({
      success: false,
      code: "SERVER_ERROR",
      message: "Request failed",
    });
  };

  return {
    list: async (_req, res) => {
      try {
        const data = await store.list();
        return res.json({
          success: true,
          data,
          server: store.serverOnly(data.map((variable) => variable.key)),
          status: store.status(),
        });
      } catch (error) {
        return fail(res, error);
      }
    },

    // Plain values of every stored variable. Needs the password again; five
    // wrong passwords lock it for 15 minutes. Never cached.
    reveal: async (req, res) => {
      res.set?.("Cache-Control", "no-store");
      const id = String(req.user?._id ?? "");
      const password = req.body?.password;
      try {
        if (!id)
          return res.status(401).json({
            success: false,
            code: "AUTH_REQUIRED",
            message: "Authentication required",
          });
        if (lockedOut(id))
          return res.status(429).json({
            success: false,
            code: "TOO_MANY_ATTEMPTS",
            message: "Too many wrong passwords. Try again in 15 minutes.",
          });
        if (typeof password !== "string" || !password)
          return res.status(400).json({
            success: false,
            code: "PASSWORD_REQUIRED",
            message: "Enter your password to show the values.",
          });
        if (!(await verifyPassword(req.user, password))) {
          noteFailure(id);
          await audit({
            req,
            action: "settings.env.reveal_denied",
            resourceType: "aqua-env",
            resourceId: "*",
            metadata: { reason: "wrong_password" },
          });
          return res.status(403).json({
            success: false,
            code: "WRONG_PASSWORD",
            message: "That password is not right.",
          });
        }
        failures.delete(id);
        const data = await store.reveal();
        await audit({
          req,
          action: "settings.env.reveal",
          resourceType: "aqua-env",
          resourceId: "*",
          metadata: { keys: data.map((v) => v.key) },
        });
        return res.json({ success: true, data });
      } catch (error) {
        return fail(res, error);
      }
    },

    get: async (req, res) => {
      try {
        return res.json({
          success: true,
          data: await store.get(req.params.key),
        });
      } catch (error) {
        return fail(res, error);
      }
    },

    set: async (req, res) => {
      try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const result = await store.set(
          req.params.key,
          {
            value: body.value,
            secret: body.secret,
            description: body.description,
          },
          req.user?._id ?? null,
        );
        const { variable } = result;
        await audit({
          req,
          action: result.created
            ? "settings.env.create"
            : "settings.env.update",
          resourceType: "aqua-env",
          resourceId: variable.key,
          before: result.previous,
          after: { secret: variable.secret, description: variable.description },
          metadata: { valueChanged: body.value !== undefined },
        });
        return res.status(result.created ? 201 : 200).json({
          success: true,
          data: variable,
          restartNote: RESTART_NOTE,
        });
      } catch (error) {
        return fail(res, error);
      }
    },

    remove: async (req, res) => {
      try {
        const result = await store.remove(req.params.key);
        await audit({
          req,
          action: "settings.env.delete",
          resourceType: "aqua-env",
          resourceId: result.key,
          before: { secret: result.secret },
          metadata: { fallback: result.fallback },
        });
        return res.json({
          success: true,
          data: result,
          restartNote: RESTART_NOTE,
        });
      } catch (error) {
        return fail(res, error);
      }
    },
  };
};

export default createAquaEnvController();
