import { Router } from "express";
import { createModeHandler } from "../runtime.js";
import type { ModeHandlers, ModeModule } from "../types.js";
import { sagaPrompt } from "./prompt.js";
import { sagaChatSchema, sagaPlanSchema } from "./schema.js";

export const sagaModule: ModeModule = {
  ...sagaPrompt,
  planSchema: sagaPlanSchema,
  chatSchema: sagaChatSchema,
};

export const sagaHandlers: ModeHandlers = {
  chat: createModeHandler(sagaModule, "chat"),
  analyze: createModeHandler(sagaModule, "analyze"),
};

/** Router aislado: /api/modes/saga/* */
export const sagaRouter = Router();

sagaRouter.get("/", (_req, res) => {
  res.json({
    id: sagaModule.id,
    label: sagaModule.label,
    hint: sagaModule.hint,
    beats: sagaModule.beats,
    defaults: sagaModule.defaults,
  });
});
sagaRouter.post("/chat", sagaHandlers.chat);
sagaRouter.post("/analyze", sagaHandlers.analyze);
