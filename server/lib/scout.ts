import { exec } from "child_process";
import fs from "fs";
import path from "path";

/**
 * Búsqueda de videos ganadores del Scout. Es infraestructura compartida:
 * no pertenece a ningún modo de producción.
 */

export function detectScoutSearch(text: string): string | null {
  const t = text.toLowerCase().trim();
  const match = t.match(
    /(?:busca|buscar|búscame|encuentra|encontrar|encuéntrame|rastrea|rastrear|rastréame|quiero que me busques|dame videos? virales? de|videos? virales? sobre|video viral sobre|video viral de)\s+(.+)/i
  );
  if (match && match[1]) {
    let query = match[1].replace(/[.?!,]+$/, "").trim();
    query = query.replace(/^(un|una|unos|unas|el|la|los|las|de|sobre|videos?|virales?)\s+/i, "");
    query = query.replace(/^(un|una|unos|unas|el|la|los|las|de|sobre|videos?|virales?)\s+/i, "");
    query = query.replace(/(?:en|por)\s+(tiktok|instagram|youtube|shorts|reels)$/i, "").trim();
    if (query.length >= 2) return query;
  }
  if (
    (t.includes("viral") || t.includes("tendencia") || t.includes("ganador")) &&
    (t.includes("busca") || t.includes("encuentra") || t.includes("quiero"))
  ) {
    let cleaned = t
      .replace(
        /(?:busca|buscar|búscame|encuentra|quiero|por favor|un|una|video|videos|viral|virales|de|sobre|en tendencias|ganadores)/gi,
        " "
      )
      .trim();
    cleaned = cleaned.replace(/\s+/g, " ");
    if (cleaned.length >= 3) return cleaned;
  }
  return null;
}

export function runScoutSearch(query: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.resolve(process.cwd(), "scratch/scout_custom_search.py");
    const cmd = `python "${scriptPath}" "${query.replace(/"/g, "")}"`;
    exec(cmd, { timeout: 60000, encoding: "utf-8" }, (err) => {
      if (err) return reject(err);
      const dataFile = path.resolve(process.cwd(), "server/data/scout_winners.json");
      if (fs.existsSync(dataFile)) {
        try {
          return resolve(JSON.parse(fs.readFileSync(dataFile, "utf-8")));
        } catch (e) {
          return reject(e);
        }
      }
      return resolve(null);
    });
  });
}
