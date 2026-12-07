// Explicit contracts for /v1/crm/content-automation
// (src/routes/crm/contentAutomation.js). See docs/CONTENT_AUTOMATION.md.
import { DEFAULT_SETTINGS, SECRETS } from "../content/settings.js";
import { PROVIDERS } from "../content/providers/index.js";

const TAG = "CRM / Content Automation";
const BASE = "/v1/crm/content-automation";

const error = (description, codes) => ({
  description,
  schema: {
    type: "object",
    properties: {
      success: { type: "boolean", example: false },
      code: { type: "string", example: codes[0], enum: codes },
      message: { type: "string" },
      details: {
        type: "object",
        description:
          'SETTINGS_INVALID only: field path -> message, e.g. { "slots.0.prepareAt": "prepareAt must be earlier than draftBy on the same day" }',
        additionalProperties: { type: "string" },
      },
    },
  },
});
const auth = {
  name: "Authorization",
  in: "header",
  type: "string",
  required: true,
};
const common = {
  401: error("Missing or invalid staff token", ["AUTH"]),
  403: error("Missing permission", ["FORBIDDEN"]),
  500: error("Server error", [
    "SERVER_ERROR",
    "SETTINGS_UNREADABLE",
    "SECRET_UNREADABLE",
  ]),
};
const ok = (data) => ({
  type: "object",
  properties: { success: { type: "boolean", example: true }, data },
});

const secretStatus = {
  type: "object",
  properties: {
    name: { type: "string", enum: Object.keys(SECRETS) },
    envKey: {
      type: "string",
      description: "aqua-env entry holding the value",
      example: "CONTENT_ANTHROPIC_API_KEY",
    },
    label: { type: "string" },
    provider: { type: "string", enum: PROVIDERS },
    secret: { type: "boolean" },
    shared: {
      type: "boolean",
      description:
        "Also used by other features (GEMINI_KEY); read-only here, managed in Settings → Environment",
    },
    configured: { type: "boolean" },
    readable: { type: "boolean" },
    value: {
      type: "string",
      description:
        "Masked ('••••' + last 4) for secrets, plain for non-secrets (model id); null when not stored",
      example: "••••Xy9Z",
    },
    defaultValue: {
      type: "string",
      description: "Used when nothing is stored (anthropic_model only)",
    },
    updatedAt: { type: "string", format: "date-time" },
  },
};

const view = ok({
  type: "object",
  properties: {
    settings: { type: "object", example: DEFAULT_SETTINGS },
    stored: {
      type: "boolean",
      description: "false = nothing saved yet; defaults shown",
    },
    updatedAt: { type: "string", format: "date-time" },
    secrets: { type: "array", items: secretStatus },
  },
});

const nameParam = {
  name: "name",
  in: "path",
  required: true,
  type: "string",
  enum: Object.keys(SECRETS),
};

export const applyContentAutomationDocs = (doc) => {
  doc.paths[`${BASE}/settings`] = {
    get: {
      tags: [TAG],
      summary: "Get content automation settings and credential status",
      description:
        "Permission settings.read. Secrets are masked; values are never returned in full.",
      parameters: [auth],
      responses: { 200: { description: "Settings", schema: view }, ...common },
    },
    put: {
      tags: [TAG],
      summary: "Update content automation settings",
      description:
        "Permission settings.manage. Partial update: objects merge key by key, arrays (slots, providerOrder) replace. The whole result is validated; unknown keys are rejected. Saved as the non-secret aqua-env entry CONTENT_AUTOMATION.",
      parameters: [
        auth,
        {
          name: "body",
          in: "body",
          required: true,
          schema: {
            type: "object",
            properties: {
              settings: { type: "object", example: { enabled: true } },
            },
          },
        },
      ],
      responses: {
        200: { description: "Saved settings", schema: view },
        400: error("Invalid settings", ["SETTINGS_INVALID"]),
        ...common,
      },
    },
  };
  const job = {
    type: "object",
    properties: {
      id: { type: "string" },
      key: { type: "string", example: "2026-12-05:afternoon" },
      kind: { type: "string", enum: ["slot", "buffer"] },
      date: { type: "string", example: "2026-12-05" },
      slot: { type: "string", example: "afternoon" },
      status: {
        type: "string",
        example: "image_branded",
        description:
          "planned, text_ready, image_raw, image_branded, ready, drafted, buffer, missed, failed:<stage>",
      },
      progress: { type: "integer", description: "0 (planned) to 5 (drafted)" },
      steps: { type: "integer", example: 5 },
      active: { type: "boolean" },
      running: {
        type: "boolean",
        description: "A worker holds the job right now",
      },
      prepareAt: { type: "string", format: "date-time" },
      draftBy: { type: "string", format: "date-time" },
      startedAt: { type: "string", format: "date-time" },
      finishedAt: { type: "string", format: "date-time" },
      attempts: { type: "integer" },
      maxAttempts: { type: "integer", example: 3 },
      nextAttemptAt: { type: "string", format: "date-time" },
      lastError: {
        type: "object",
        properties: {
          stage: { type: "string" },
          code: { type: "string" },
          message: { type: "string" },
          at: { type: "string" },
        },
      },
      topic: { type: "string" },
      title: { type: "string" },
      slug: { type: "string" },
      wordCount: { type: "integer" },
      warnings: { type: "array", items: { type: "string" } },
      imageProvider: { type: "string", example: "svg" },
      rawImageUrl: { type: "string" },
      bannerUrl: { type: "string" },
      blogId: {
        type: "string",
        description: "The unpublished draft, once created",
      },
      adminUrl: { type: "string" },
      fillsSlot: {
        type: "string",
        description: "Buffer jobs: the slot this spare post replaces",
      },
      filledBy: {
        type: "string",
        description: "Slot jobs: the spare post that replaced it",
      },
      history: {
        type: "array",
        items: {
          type: "object",
          properties: {
            status: { type: "string" },
            from: { type: "string" },
            stage: { type: "string" },
            note: { type: "string" },
            at: { type: "string" },
          },
        },
      },
    },
  };
  doc.paths[`${BASE}/jobs`] = {
    get: {
      tags: [TAG],
      summary:
        "Slot board: one day's blog jobs and the spare posts (read-only)",
      parameters: [
        auth,
        {
          name: "date",
          in: "query",
          type: "string",
          required: false,
          description: "YYYY-MM-DD in the configured time zone; default today",
        },
      ],
      responses: {
        200: {
          description: "Jobs for the day",
          schema: ok({
            type: "object",
            properties: {
              date: { type: "string" },
              timezone: { type: "string" },
              enabled: { type: "boolean" },
              health: {
                type: "object",
                description: "Blog job status and the latest watchdog findings",
                properties: {
                  dispatcher: {
                    type: "object",
                    properties: {
                      enabled: { type: "boolean" },
                      lastRunAt: { type: "string", format: "date-time" },
                      lastStatus: { type: "string", example: "success" },
                      lastError: { type: "string" },
                      nextRunAt: { type: "string", format: "date-time" },
                    },
                  },
                  watchdog: {
                    type: "object",
                    properties: {
                      checkedAt: { type: "string", format: "date-time" },
                      findings: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            key: {
                              type: "string",
                              example: "at_risk:2026-12-05:afternoon",
                            },
                            level: {
                              type: "string",
                              enum: ["critical", "warning", "info"],
                            },
                            message: { type: "string" },
                          },
                        },
                      },
                    },
                  },
                },
              },
              slots: { type: "array", items: { type: "object" } },
              jobs: { type: "array", items: job },
              buffer: {
                type: "object",
                properties: {
                  target: { type: "integer" },
                  ready: { type: "integer" },
                  jobs: { type: "array", items: job },
                },
              },
              generatedAt: { type: "string", format: "date-time" },
            },
          }),
        },
        400: error("Bad date", ["INVALID_DATE"]),
        ...common,
      },
    },
  };
  const keyParam = {
    name: "key",
    in: "path",
    type: "string",
    required: true,
    description: "Job key, e.g. 2026-12-06:morning (URL-encoded)",
  };
  const seenBody = {
    name: "body",
    in: "body",
    required: false,
    schema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          description:
            "Status the CRM showed; the action is refused with JOB_CHANGED if the job has moved on",
        },
      },
    },
  };
  const runResult = {
    type: "object",
    properties: {
      started: { type: "boolean" },
      reason: {
        type: "string",
        description: "already_running, not_created or an error message",
      },
    },
  };
  const actionErrors = (codes) => ({
    404: error("Unknown job", ["JOB_NOT_FOUND"]),
    409: error("Not possible in the job's current state", codes),
    ...common,
  });
  doc.paths[`${BASE}/jobs/{key}`] = {
    get: {
      tags: [TAG],
      summary:
        "One job in full: plan, article, image, banner, checks, draft, history",
      description:
        "Permission settings.read. Read-only. actions says which of retry/skip/runNow are possible now.",
      parameters: [keyParam, auth],
      responses: {
        200: { description: "Job detail", schema: ok({ type: "object" }) },
        404: error("Unknown job", ["JOB_NOT_FOUND"]),
        ...common,
      },
    },
  };
  doc.paths[`${BASE}/jobs/{key}/retry`] = {
    post: {
      tags: [TAG],
      summary: "Retry a failed or missed job, or resume a skipped one",
      description:
        "Permission settings.manage. Restarts at the step that failed (a failed validation restarts at the article). A deadline that has passed or is under 30 min away moves 2 h ahead. Refused when a spare post already took the slot. Starts the blog job straight away. Never publishes.",
      parameters: [keyParam, auth, seenBody],
      responses: {
        200: {
          description: "Job queued again",
          schema: ok({
            type: "object",
            properties: {
              job: { type: "object" },
              resumedAt: { type: "string" },
              deadlineMoved: { type: "boolean" },
              run: runResult,
            },
          }),
        },
        ...actionErrors([
          "JOB_CHANGED",
          "ALREADY_FILLED",
          "NOT_RETRYABLE",
          "JOB_RUNNING",
          "AUTOMATION_OFF",
        ]),
      },
    },
  };
  doc.paths[`${BASE}/jobs/{key}/skip`] = {
    post: {
      tags: [TAG],
      summary: "Skip a slot that hasn't finished (no draft, no spare post)",
      description:
        "Permission settings.manage. Slot jobs only, not while a worker holds the job. Undo with retry.",
      parameters: [keyParam, auth, seenBody],
      responses: {
        200: {
          description: "Skipped",
          schema: ok({
            type: "object",
            properties: { job: { type: "object" } },
          }),
        },
        ...actionErrors(["JOB_CHANGED", "NOT_SKIPPABLE", "JOB_RUNNING"]),
      },
    },
  };
  doc.paths[`${BASE}/jobs/{key}/run-now`] = {
    post: {
      tags: [TAG],
      summary:
        "Start a waiting job now instead of at its prepare time or next retry",
      description:
        "Permission settings.manage. Starts the blog job straight away.",
      parameters: [keyParam, auth, seenBody],
      responses: {
        200: {
          description: "Started",
          schema: ok({
            type: "object",
            properties: { job: { type: "object" }, run: runResult },
          }),
        },
        ...actionErrors(["JOB_CHANGED", "NOT_RUNNABLE", "AUTOMATION_OFF"]),
      },
    },
  };
  doc.paths[`${BASE}/run/{name}`] = {
    post: {
      tags: [TAG],
      summary: "Run the watchdog or the blog job now",
      description: "Permission settings.manage.",
      parameters: [
        {
          name: "name",
          in: "path",
          type: "string",
          required: true,
          enum: ["watchdog", "dispatcher"],
        },
        auth,
      ],
      responses: {
        200: { description: "Run started (or why not)", schema: ok(runResult) },
        404: error("Unknown job", ["UNKNOWN_JOB"]),
        ...common,
      },
    },
  };
  doc.paths[`${BASE}/banners/candidates`] = {
    get: {
      tags: [TAG],
      summary: "Blogs without a title image (for Claude banners)",
      description:
        "Permission settings.read. status=draft (default) or published (includes old blogs with no status). Newest first. bannerJob is set when a banner job for the blog is still running.",
      parameters: [
        auth,
        {
          name: "status",
          in: "query",
          type: "string",
          enum: ["draft", "published"],
          required: false,
        },
        { name: "page", in: "query", type: "integer", required: false },
        {
          name: "limit",
          in: "query",
          type: "integer",
          required: false,
          description: "1-100, default 50",
        },
      ],
      responses: {
        200: {
          description: "Image-less drafts",
          schema: ok({
            type: "object",
            properties: {
              status: { type: "string", enum: ["draft", "published"] },
              page: { type: "integer" },
              limit: { type: "integer" },
              total: { type: "integer" },
              drafts: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    blogId: { type: "string" },
                    title: { type: "string" },
                    slug: { type: "string" },
                    status: { type: "string" },
                    createdAt: { type: "string" },
                    bannerJob: { type: "object" },
                  },
                },
              },
            },
          }),
        },
        ...common,
      },
    },
  };
  doc.paths[`${BASE}/banners`] = {
    post: {
      tags: [TAG],
      summary: "Queue a Claude banner for each chosen image-less blog",
      description:
        "Permission settings.manage. One banner job per blog (Claude banner text and illustration, branded banner with the real logo, attached as the title image). Published blogs are only queued with allowPublished: true (otherwise skipped as is_published); their status and article are never changed. Blogs that already have an image, are already queued or had a job today are skipped with a reason. Never rewrites, deletes, publishes or unpublishes a blog. Starts the blog job.",
      parameters: [
        auth,
        {
          name: "body",
          in: "body",
          required: true,
          schema: {
            type: "object",
            required: ["blogIds"],
            properties: {
              blogIds: {
                type: "array",
                maxItems: 50,
                items: { type: "string" },
              },
              allowPublished: {
                type: "boolean",
                description:
                  "true to include published blogs (CRM Published list, after confirming they are live)",
              },
            },
          },
        },
      ],
      responses: {
        200: {
          description: "Queued and skipped drafts",
          schema: ok({
            type: "object",
            properties: {
              queued: { type: "array", items: { type: "object" } },
              skipped: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    blogId: { type: "string" },
                    reason: {
                      type: "string",
                      enum: [
                        "not_found",
                        "not_a_draft",
                        "is_published",
                        "has_image",
                        "already_queued",
                        "done_today",
                      ],
                    },
                  },
                },
              },
              run: { type: "object" },
            },
          }),
        },
        400: error("Bad request", ["INVALID_BLOG_IDS", "TOO_MANY"]),
        409: error("Automation is off", ["AUTOMATION_OFF"]),
        ...common,
      },
    },
  };
  doc.paths[`${BASE}/secrets/{name}`] = {
    put: {
      tags: [TAG],
      summary: "Store a provider credential (write-only)",
      description:
        "Permission settings.manage. Encrypted in aqua-env. The response shows only the masked value.",
      parameters: [
        nameParam,
        auth,
        {
          name: "body",
          in: "body",
          required: true,
          schema: {
            type: "object",
            required: ["value"],
            properties: { value: { type: "string" } },
          },
        },
      ],
      responses: {
        200: { description: "Stored", schema: view },
        400: error("Invalid value", ["INVALID_VALUE"]),
        404: error("Unknown secret", ["UNKNOWN_SECRET"]),
        409: error("Shared with other features", ["SHARED_SECRET"]),
        503: error("Encryption key missing on the server", [
          "ENCRYPTION_KEY_MISSING",
        ]),
        ...common,
      },
    },
    delete: {
      tags: [TAG],
      summary: "Remove a provider credential",
      description: "Permission settings.manage.",
      parameters: [nameParam, auth],
      responses: {
        200: { description: "Removed", schema: view },
        404: error("Unknown or not stored", ["UNKNOWN_SECRET", "NOT_FOUND"]),
        409: error("Shared with other features", ["SHARED_SECRET"]),
        ...common,
      },
    },
  };
  doc.paths[`${BASE}/providers/{provider}/test`] = {
    post: {
      tags: [TAG],
      summary: "Test a provider with one tiny real call",
      description:
        "Permission settings.manage. anthropic: a few-token Messages request with the stored model. cloudflare: one short embedding. gemini: reads the configured image model's metadata. discord: posts a test message to the webhook. Always 200; check data.ok.",
      parameters: [
        {
          name: "provider",
          in: "path",
          required: true,
          type: "string",
          enum: PROVIDERS,
        },
        auth,
      ],
      responses: {
        200: {
          description: "Test result",
          schema: ok({
            type: "object",
            properties: {
              provider: { type: "string", enum: PROVIDERS },
              ok: { type: "boolean" },
              message: {
                type: "string",
                example: "Claude API OK (claude-haiku-5-5)",
              },
              durationMs: { type: "integer" },
              detail: {
                type: "object",
                properties: {
                  code: {
                    type: "string",
                    example: "NOT_CONFIGURED",
                    description:
                      "NOT_CONFIGURED, AUTH, MODEL_NOT_FOUND, RATE_LIMITED, TIMEOUT, NETWORK, REFUSAL, BAD_REQUEST, PROVIDER_ERROR",
                  },
                  status: { type: "integer" },
                  model: { type: "string" },
                },
              },
            },
          }),
        },
        404: error("Unknown provider", ["UNKNOWN_PROVIDER"]),
        ...common,
      },
    },
  };
  return doc;
};
