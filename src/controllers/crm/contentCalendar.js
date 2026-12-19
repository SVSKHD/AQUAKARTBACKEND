import { writeAudit } from "../../services/audit.js";
import { contentSettings } from "../../content/settings.js";
import { BoardError } from "../../content/board.js";
import { createContentCalendar } from "../../content/calendar/service.js";
import { createMongoCalendarSources } from "../../content/calendar/sources.js";

// CRM Blog Automation → Calendar. Reads are settings.read; the two
// occurrence actions (skip / restore / move one occurrence) are
// settings.manage and audited. Approve, publish, schedule, retry and the
// like use their existing endpoints (social posts, content jobs).
export const createContentCalendarController = ({
  calendar = createContentCalendar({
    sources: createMongoCalendarSources(),
    settingsService: contentSettings,
  }),
  audit = writeAudit,
} = {}) => {
  const actorOf = (req) =>
    req.user?.name ||
    req.user?.email ||
    (req.user?._id ? String(req.user._id) : null);

  const fail = (res, error) => {
    if (error instanceof BoardError || (error?.code && error?.status))
      return res.status(error.status || 400).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    console.error("content-calendar:", error?.message || error);
    return res.status(500).json({
      success: false,
      code: "CALENDAR_FAILED",
      message: "The calendar could not be loaded",
    });
  };

  const read = (fn) => async (req, res) => {
    try {
      return res.json({ success: true, data: await fn(req.query || {}) });
    } catch (error) {
      return fail(res, error);
    }
  };

  const act = (name, auditAction) => async (req, res) => {
    try {
      const body = req.body || {};
      const data = await calendar[name]({
        date: typeof body.date === "string" ? body.date : undefined,
        slot: typeof body.slot === "string" ? body.slot : undefined,
        prepareAt:
          typeof body.prepareAt === "string" ? body.prepareAt : undefined,
        draftBy: typeof body.draftBy === "string" ? body.draftBy : undefined,
        actor: actorOf(req),
      });
      await audit({
        req,
        action: auditAction,
        resourceType: "content-job",
        resourceId: data.key,
        metadata: { date: body.date, slot: body.slot },
      });
      return res.json({ success: true, data });
    } catch (error) {
      return fail(res, error);
    }
  };

  return {
    items: read((q) => calendar.items(q)),
    overview: read(() => calendar.overview()),
    budget: read((q) =>
      calendar.budget({
        from: q.from || undefined,
        to: q.to || undefined,
        horizonDays: q.horizonDays,
      }),
    ),
    forecast: read((q) => calendar.forecast(q)),
    history: read((q) => calendar.history(q)),
    festivals: read((q) => calendar.festivals(q)),
    skipOccurrence: act("skipOccurrence", "content_calendar.occurrence.skip"),
    restoreOccurrence: act(
      "restoreOccurrence",
      "content_calendar.occurrence.restore",
    ),
    moveOccurrence: act("moveOccurrence", "content_calendar.occurrence.move"),
  };
};

export default createContentCalendarController();
