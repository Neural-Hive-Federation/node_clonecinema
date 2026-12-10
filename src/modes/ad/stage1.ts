import type { Project, Shot } from "../../types";
import type { Stage1Status } from "../types";

/**
 * REGLA DE ORO DEL MODO ANUNCIO (Etapa 1):
 * Ninguna imagen cruda sube a WAN 2.1 en un anuncio sin pasar primero por el
 * Compositor Real de Escena o sin subirse como imagen personalizada del plano.
 */
export function getAdStage1Status(shot: Shot, project: Project): Stage1Status {
  if (project.mode !== "ad") {
    return { readyForWan: true, badge: "standard" };
  }

  if (!shot.imageUrl) {
    return {
      readyForWan: false,
      badge: "needs_stage1",
      reason: `Plano ${shot.number} aún no tiene imagen generada.`,
    };
  }

  if (shot.imageSource === "ai_composed") {
    return { readyForWan: true, badge: "ai_composed" };
  }

  if (shot.imageSource === "user_custom") {
    return { readyForWan: true, badge: "user_custom" };
  }

  const loc =
    (shot.locationId ? project.locations.find((l) => l.id === shot.locationId) : undefined) ||
    project.locations[0];
  const hasSetImage = Boolean(loc?.imageUrl);

  const img = shot.imageUrl.trim();
  const isRawActorOrProp =
    shot.imageSource === "raw_actor" ||
    (project.characters || []).some((c) => c.avatarUrl && c.avatarUrl.trim() === img) ||
    (project.props || []).some((p) => p.imageUrl && p.imageUrl.trim() === img);

  if (hasSetImage && isRawActorOrProp) {
    return {
      readyForWan: false,
      badge: "needs_stage1",
      reason: `Plano ${shot.number} aún tiene la foto cruda sin componer en el Set "${loc?.name || "Set"}".`,
    };
  }

  return { readyForWan: true, badge: "user_custom" };
}
