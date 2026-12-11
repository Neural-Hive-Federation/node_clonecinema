import { Router } from "express";
import { createModeHandler } from "../runtime.js";
import type { ModeHandlers, ModeModule } from "../types.js";
import { adPrompt } from "./prompt.js";
import { adChatSchema, adPlanSchema } from "./schema.js";

export const adModule: ModeModule = {
  ...adPrompt,
  planSchema: adPlanSchema,
  chatSchema: adChatSchema,
};

export const adHandlers: ModeHandlers = {
  chat: createModeHandler(adModule, "chat"),
  analyze: createModeHandler(adModule, "analyze"),
};

/** Router aislado: /api/modes/ad/* */
export const adRouter = Router();

adRouter.get("/", (_req, res) => {
  res.json({
    id: adModule.id,
    label: adModule.label,
    hint: adModule.hint,
    beats: adModule.beats,
    defaults: adModule.defaults,
  });
});
adRouter.post("/chat", adHandlers.chat);
adRouter.post("/analyze", adHandlers.analyze);
