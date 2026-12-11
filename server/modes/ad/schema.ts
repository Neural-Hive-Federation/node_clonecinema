import { Type } from "@google/genai";
import { PLAN_REQUIRED, chatSchemaFor, planProperties } from "../shared.js";

/** Esquema del plan del modo anuncio. `mode` solo admite "ad". */
export const adPlanSchema = {
  type: Type.OBJECT,
  properties: planProperties("ad"),
  required: PLAN_REQUIRED,
};

export const adChatSchema = chatSchemaFor(adPlanSchema);
