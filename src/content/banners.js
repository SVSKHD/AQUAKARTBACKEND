import ContentJob from "../models/content/contentJob.js";
import { BoardError } from "./board.js";
import { CONTENT_SCHEDULER_KEY } from "./schedulerSync.js";
import { localDate } from "./lib/time.js";
import { RUNNABLE, jobKey } from "./statuses.js";

// Banners for existing image-less drafts (CRM: Blog Automation → "Add
// images to drafts"). Lists the drafts that have no title image and queues
// one banner job per chosen draft; the normal blog job then runs them
// (Claude banner text and illustration, branded banner, attach). Nothing
// here rewrites, publishes or deletes a blog.

export const MAX_BANNERS_PER_REQUEST = 50;
// Plenty of time behind the day's slots; a job still unfinished after this
// is marked missed and can be retried.
export const BANNER_WINDOW_MS = 24 * 60 * 60 * 1000;
const ID = /^[a-f\d]{24}$/i;

export const createBannerRequests = ({
  Job = ContentJob,
  repo,
  store,
  settingsService,
  runScheduledJob,
  clock = Date.now,
}) => {
  const activeJobsFor = async (blogIds) => {
    if (!blogIds.length) return new Map();
    const rows = await Job.find({
      kind: "banner",
      blog: { $in: blogIds },
      status: { $in: RUNNABLE },
    })
      .select("key blog status")
      .lean();
    return new Map(rows.map((row) => [String(row.blog), row]));
  };

  return {
    // Blogs without a title image (status "draft" or "published"), with
    // any banner job already running.
    async candidates({ page = 1, limit = 50, status = "draft" } = {}) {
      const size = Math.min(Math.max(Number(limit) || 50, 1), 100);
      const current = Math.max(Number(page) || 1, 1);
      const which = status === "published" ? "published" : "draft";
      const { rows, total } = await repo.listImagelessBlogs({
        status: which,
        limit: size,
        skip: (current - 1) * size,
      });
      const active = await activeJobsFor(rows.map((row) => row._id));
      return {
        status: which,
        page: current,
        limit: size,
        total,
        drafts: rows.map((row) => {
          const job = active.get(String(row._id));
          return {
            blogId: String(row._id),
            title: row.title,
            slug: row.slug || null,
            status: row.status || "published",
            createdAt: row.createdAt
              ? new Date(row.createdAt).toISOString()
              : null,
            bannerJob: job ? { key: job.key, status: job.status } : null,
          };
        }),
      };
    },

    // Queues one banner job per blog. Idempotent: a blog that already has
    // an image, a running banner job or today's job is reported, not queued
    // again. Published blogs are only queued with allowPublished (the CRM's
    // "Published" list, after the staff member confirms they are live).
    async request(blogIds, { userId, allowPublished = false } = {}) {
      const settings = await settingsService.getContentSettings();
      if (!settings.enabled)
        throw new BoardError(
          "AUTOMATION_OFF",
          "Automation is off. Turn it on in Blog Automation → Settings first.",
          409,
        );
      const ids = [
        ...new Set((Array.isArray(blogIds) ? blogIds : []).map(String)),
      ];
      if (!ids.length || ids.some((id) => !ID.test(id)))
        throw new BoardError(
          "INVALID_BLOG_IDS",
          "Send blogIds: a list of blog ids",
        );
      if (ids.length > MAX_BANNERS_PER_REQUEST)
        throw new BoardError(
          "TOO_MANY",
          `At most ${MAX_BANNERS_PER_REQUEST} drafts at a time`,
        );

      const now = new Date(clock());
      const date = localDate(now, settings.timezone);
      const active = await activeJobsFor(ids);
      const queued = [];
      const skipped = [];
      for (const blogId of ids) {
        const blog = await repo.loadBlogForBanner(blogId);
        if (!blog) {
          skipped.push({ blogId, reason: "not_found" });
          continue;
        }
        const status = blog.status || "published";
        const live = status === "published";
        if (status !== "draft" && !(live && allowPublished)) {
          skipped.push({
            blogId,
            reason: live ? "is_published" : "not_a_draft",
          });
          continue;
        }
        if (blog.titleImages?.length) {
          skipped.push({ blogId, reason: "has_image" });
          continue;
        }
        if (active.has(blogId)) {
          skipped.push({ blogId, reason: "already_queued" });
          continue;
        }
        const slot = `banner-${blogId}`;
        const key = jobKey(date, slot);
        const { created } = await store.ensureSlotJob(
          {
            key,
            channel: "blog_banner",
            kind: "banner",
            date,
            slot,
            timezone: settings.timezone,
            prepareAt: now,
            draftBy: new Date(now.getTime() + BANNER_WINDOW_MS),
            blog: blog._id,
            liveBlog: live,
          },
          now,
        );
        if (created) queued.push({ blogId, key, live });
        // Today's job for this draft ended (e.g. failed): retry it instead.
        else skipped.push({ blogId, reason: "done_today", key });
      }

      let run = null;
      if (queued.length && runScheduledJob) {
        try {
          run = await runScheduledJob(CONTENT_SCHEDULER_KEY, userId);
        } catch (error) {
          run = { started: false, reason: String(error?.message || error) };
        }
      }
      return { queued, skipped, run };
    },
  };
};
