import {
  brandStage,
  draftStage,
  imageStage,
  planStage,
  validateStage,
  writeStage,
} from "./stages.js";

// Blog channel: the only content channel (Instagram is paused).
//
// Stages: plan, write, image, brand, validate, draft. The draft stage creates
// an UNPUBLISHED draft through the existing blog tools; staff review and
// publish it in the CRM. Nothing in this channel publishes.

export const blogChannel = Object.freeze({
  name: "blog",
  stages: Object.freeze({
    plan: planStage,
    write: writeStage,
    image: imageStage,
    brand: brandStage,
    validate: validateStage,
    draft: draftStage,
  }),
  // A finished spare post keeps its topic: mark it used so no other job
  // writes the same topic while it waits.
  onBuffered: async ({ outputs, deps }) => {
    if (outputs.plan?.topicId)
      await deps.repo.markTopicUsed(outputs.plan.topicId);
  },
});
