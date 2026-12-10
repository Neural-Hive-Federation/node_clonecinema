import { Router } from "express";
import { createModeHandler } from "../runtime";
import type { ModeHandlers, ModeModule } from "../types";
import { clonePrompt } from "./prompt";
import { cloneChatSchema, clonePlanSchema } from "./schema";

export const cloneModule: ModeModule = {
  ...clonePrompt,
  planSchema: clonePlanSchema,
  chatSchema: cloneChatSchema,
};

export const cloneHandlers: ModeHandlers = {
  chat: createModeHandler(cloneModule, "chat"),
  analyze: createModeHandler(cloneModule, "analyze"),
};

/** Router aislado: /api/modes/clone/* */
export const cloneRouter = Router();

cloneRouter.get("/", (_req, res) => {
  res.json({
    id: cloneModule.id,
    label: cloneModule.label,
    hint: cloneModule.hint,
    beats: cloneModule.beats,
    defaults: cloneModule.defaults,
  });
});
cloneRouter.post("/chat", cloneHandlers.chat);
cloneRouter.post("/analyze", cloneHandlers.analyze);
