import { Router } from "express";
import { createModeHandler } from "../runtime";
import type { ModeHandlers, ModeModule } from "../types";
import { sagaPrompt } from "./prompt";
import { sagaChatSchema, sagaPlanSchema } from "./schema";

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
