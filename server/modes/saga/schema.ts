import { Type } from "@google/genai";
import { PLAN_REQUIRED, chatSchemaFor, planProperties } from "../shared.js";

/** Esquema del plan del modo saga. `mode` solo admite "saga". */
export const sagaPlanSchema = {
  type: Type.OBJECT,
  properties: planProperties("saga"),
  required: PLAN_REQUIRED,
};

export const sagaChatSchema = chatSchemaFor(sagaPlanSchema);
