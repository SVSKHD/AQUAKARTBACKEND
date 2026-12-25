import { contentSettings } from "../../content/settings.js";
import { createPublishingHistory } from "../../social/publishingHistory/service.js";
import { createMongoHistorySources } from "../../social/publishingHistory/sources.js";

// CRM → Social → Publishing history (read-only, social.read).
export const createPublishingHistoryController = ({
  history = createPublishingHistory({
    sources: createMongoHistorySources(),
    getSettings: () => contentSettings.getContentSettings(),
  }),
} = {}) => ({
  list: async (req, res) => {
    try {
      return res.json({
        success: true,
        data: await history.list(req.query || {}),
      });
    } catch (error) {
      if (error?.status === 400)
        return res.status(400).json({
          success: false,
          code: error.code,
          message: error.message,
          details: { field: error.field },
        });
      console.error("publishing-history:", error?.message || error);
      return res.status(500).json({
        success: false,
        code: "PUBLISHING_HISTORY_FAILED",
        message: "The publishing history could not be loaded",
      });
    }
  },
});
