import { Type } from "@google/genai";
import { PLAN_REQUIRED, chatSchemaFor, planProperties } from "../shared.js";

/** Esquema del plan del modo clon viral. `mode` solo admite "clone". */
export const clonePlanSchema = {
  type: Type.OBJECT,
  properties: planProperties("clone"),
  required: PLAN_REQUIRED,
};

export const cloneChatSchema = chatSchemaFor(clonePlanSchema);
