import { Router } from "express";
import { createSign } from "crypto";
import { requireAuth, requirePermission } from "../auth.js";

// Registro fotográfico: consulta EN VIVO la hoja de Google (respuestas del formulario)
// y devuelve los CDs diligenciados para una orden. No guarda nada en base de datos.
//
// Variables de entorno (Render):
//   GOOGLE_CLIENT_EMAIL  correo de la cuenta de servicio (xxx@yyy.iam.gserviceaccount.com)
//   GOOGLE_PRIVATE_KEY   llave privada de la cuenta de servicio (con los \n tal como vienen en el JSON)
//   REGISTRO_FOTO_SHEET_ID  (opcional) ID de la hoja; por defecto la del formulario
//   REGISTRO_FOTO_SHEET_GID (opcional) gid de la pestaña; por defecto 798678303

export const registroFotograficoRouter = Router();

const DEFAULT_SHEET_ID = "1sigi6yCKbDSrmiBLy7CPdbBelbpyUXyEaraaZCp1qTQ";
const DEFAULT_SHEET_GID = 798678303;
const CACHE_MS = 30_000;

// Encabezados de la fila 1 de la hoja. Se comparan sin mayúsculas, tildes ni espacios,
// así que si mueven o agregan columnas el módulo sigue funcionando.
const HEADERS = {
  ot: ["OT", "ORDEN", "ORDEN DE TRABAJO"],
  cd: ["CD"],
  llave: ["LLAVE"],
  fechaEjecucion: ["FECHA DE EJECUCION", "FECHA EJECUCION"],
  responsable: ["RESPONSABLE", "RESPONSABLES"],
  direccion: ["DIRECCION"],
  barrioFinca: ["BARRIO/FINCA", "BARRIO / FINCA", "BARRIO FINCA", "BARRIO"]
} as const;

type HeaderKey = keyof typeof HEADERS;

// Columnas de respaldo si el encabezado no se reconoce (0 = A): orden en B, CD en C.
const COL_OT = 1;
const COL_CD = 2;

function normHeader(v: unknown) {
  return String(v ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return String(v);
  return String(v).trim();
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

// FECHA DE EJECUCION: número de serie de Sheets (fecha real) o texto dd/mm/yyyy. Siempre día/mes/año.
export function parseFechaEjecucion(v: unknown): { dd: string; mm: string; yyyy: string } | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    // Serie de Sheets: días desde 1899-12-30 (la parte decimal es la hora local de la hoja).
    const ms = Math.round((Math.floor(v) - 25569) * 86400000);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    return { dd: pad2(d.getUTCDate()), mm: pad2(d.getUTCMonth() + 1), yyyy: String(d.getUTCFullYear()) };
  }
  const s = cellText(v);
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(s);
  if (m) {
    const dd = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    let yyyy = parseInt(m[3], 10);
    if (yyyy < 100) yyyy += 2000;
    if (dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12) return { dd: pad2(dd), mm: pad2(mm), yyyy: String(yyyy) };
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return { dd: iso[3], mm: iso[2], yyyy: iso[1] };
  return null;
}

// Si el valor de BARRIO/FINCA habla de una finca, va en la casilla "Finca"; si no, en "Barrio/ Vereda".
export function splitBarrioFinca(v: string) {
  const text = v.trim();
  if (!text) return { barrio: "", finca: "" };
  const plain = text.normalize("NFD").replace(/[̀-ͯ]/g, "");
  if (/\bfincas?\b/i.test(plain)) return { barrio: "", finca: text };
  return { barrio: text, finca: "" };
}

export type RegistroCd = {
  cd: string;
  llave: string;
  responsable: string;
  direccion: string;
  barrio: string;
  finca: string;
  fecha: { dd: string; mm: string; yyyy: string } | null;
};

export class SheetError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 502
  ) {
    super(message);
  }
}

// Busca los CDs de una orden dentro de las filas de la hoja (fila 0 = encabezados).
export function findCdsForOrden(rows: unknown[][], orden: string): RegistroCd[] {
  if (!rows.length) throw new SheetError("SHEET_EMPTY", "La hoja de Google no tiene datos.");
  const header = rows[0].map(normHeader);
  // Palabras de cada encabezado (en Google Forms el encabezado es el texto completo de la pregunta).
  const words = rows[0].map((h) =>
    String(h ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toUpperCase()
      .split(/[^A-Z0-9]+/)
      .filter(Boolean)
  );
  const used = new Set<number>();
  const idx = {} as Record<HeaderKey, number>;
  const pick = (i: number) => {
    if (i >= 0) used.add(i);
    return i;
  };
  for (const key of Object.keys(HEADERS) as HeaderKey[]) {
    const wanted = HEADERS[key].map(normHeader);
    // 1) Encabezado exacto.
    let i = header.findIndex((h, k) => !used.has(k) && wanted.includes(h));
    // 2) Para OT y CD: el encabezado contiene la palabra suelta (p. ej. "Número de CD", "OT asignada").
    if (i < 0 && (key === "ot" || key === "cd")) {
      i = words.findIndex((w, k) => !used.has(k) && w.includes(key.toUpperCase()));
    }
    // 3) Para los demás: el encabezado contiene el texto buscado (p. ej. "Fecha de ejecución de la visita").
    if (i < 0 && key !== "ot" && key !== "cd") {
      i = header.findIndex((h, k) => !used.has(k) && wanted.some((w) => h.includes(w)));
    }
    idx[key] = pick(i);
  }
  // 4) Respaldo: la orden está en la columna B y el CD en la columna C.
  if (idx.ot < 0 && !used.has(COL_OT)) idx.ot = pick(COL_OT);
  if (idx.cd < 0 && !used.has(COL_CD)) idx.cd = pick(COL_CD);
  const missing = (["ot", "cd"] as HeaderKey[]).filter((k) => idx[k] < 0).map((k) => k.toUpperCase());
  if (missing.length) {
    const vistos = rows[0].map((h) => String(h ?? "").trim()).filter(Boolean).join(" | ");
    throw new SheetError(
      "SHEET_HEADERS",
      `La hoja de Google no tiene la columna ${missing.join(" ni ")} en la fila 1. Encabezados encontrados: ${vistos}`
    );
  }

  const target = orden.trim();
  const byCd = new Map<string, RegistroCd>();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    if (cellText(r[idx.ot]) !== target) continue;
    const cd = cellText(r[idx.cd]);
    if (!cd) continue;
    const get = (k: HeaderKey) => (idx[k] >= 0 ? cellText(r[idx[k]]) : "");
    const { barrio, finca } = splitBarrioFinca(get("barrioFinca"));
    // La última fila de la hoja es la más reciente: sobrescribe a las anteriores del mismo CD.
    byCd.set(cd, {
      cd,
      llave: get("llave"),
      responsable: get("responsable"),
      direccion: get("direccion"),
      barrio,
      finca,
      fecha: idx.fechaEjecucion >= 0 ? parseFechaEjecucion(r[idx.fechaEjecucion]) : null
    });
  }
  return [...byCd.values()];
}

// ---------- Google Sheets API (cuenta de servicio, sin librerías) ----------

function b64url(input: Buffer | string) {
  return Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

let tokenCache: { token: string; exp: number } | null = null;

async function getAccessToken() {
  const email = (process.env.GOOGLE_CLIENT_EMAIL ?? "").trim();
  const rawKey = process.env.GOOGLE_PRIVATE_KEY ?? "";
  if (!email || !rawKey.trim()) {
    throw new SheetError(
      "SHEET_NOT_CONFIGURED",
      "Falta configurar GOOGLE_CLIENT_EMAIL y GOOGLE_PRIVATE_KEY en el servidor.",
      500
    );
  }
  if (tokenCache && tokenCache.exp - 60_000 > Date.now()) return tokenCache.token;

  const key = rawKey.replace(/^"|"$/g, "").replace(/\\n/g, "\n");
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(
    JSON.stringify({
      iss: email,
      scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600
    })
  );
  let signature: string;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(`${head}.${claim}`);
    signature = b64url(signer.sign(key));
  } catch {
    throw new SheetError("SHEET_BAD_KEY", "GOOGLE_PRIVATE_KEY no es una llave privada válida.", 500);
  }

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${head}.${claim}.${signature}`
    })
  });
  const data = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
  if (!res.ok || !data?.access_token) {
    throw new SheetError("SHEET_AUTH", "Google rechazó la cuenta de servicio. Revise GOOGLE_CLIENT_EMAIL y GOOGLE_PRIVATE_KEY.");
  }
  tokenCache = { token: data.access_token, exp: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return data.access_token;
}

async function sheetsGet(url: string, token: string) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 403 || res.status === 404) {
    throw new SheetError(
      "SHEET_NO_ACCESS",
      `No hay acceso a la hoja de Google. Compártala como lector con ${process.env.GOOGLE_CLIENT_EMAIL ?? "la cuenta de servicio"}.`
    );
  }
  if (!res.ok) throw new SheetError("SHEET_ERROR", `La hoja de Google no respondió (HTTP ${res.status}).`);
  return res.json() as Promise<unknown>;
}

let rowsCache: { rows: unknown[][]; at: number } | null = null;

async function loadRows(force: boolean) {
  if (!force && rowsCache && Date.now() - rowsCache.at < CACHE_MS) return rowsCache.rows;
  const sheetId = (process.env.REGISTRO_FOTO_SHEET_ID ?? "").trim() || DEFAULT_SHEET_ID;
  const gid = Number(process.env.REGISTRO_FOTO_SHEET_GID ?? "") || DEFAULT_SHEET_GID;
  const token = await getAccessToken();
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}`;

  // El nombre de la pestaña se busca por su gid, así no importa si le cambian el nombre.
  const meta = (await sheetsGet(`${base}?fields=sheets.properties(sheetId,title)`, token)) as {
    sheets?: { properties?: { sheetId?: number; title?: string } }[];
  };
  const title = meta.sheets?.find((s) => s.properties?.sheetId === gid)?.properties?.title;
  if (!title) throw new SheetError("SHEET_TAB", `No se encontró la pestaña con gid ${gid} en la hoja de Google.`);

  const range = encodeURIComponent(`'${title.replace(/'/g, "''")}'!A:Z`);
  const values = (await sheetsGet(
    `${base}/values/${range}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER&majorDimension=ROWS`,
    token
  )) as { values?: unknown[][] };
  const rows = values.values ?? [];
  rowsCache = { rows, at: Date.now() };
  return rows;
}

registroFotograficoRouter.get("/cds", requireAuth, requirePermission("REGISTRO_FOTOGRAFICO"), async (req, res) => {
  const orden = String(req.query.orden ?? "").trim();
  if (!orden) {
    res.status(400).json({ error: "ORDEN_REQUERIDA", message: "Digite el número de orden." });
    return;
  }
  try {
    const rows = await loadRows(String(req.query.refresh ?? "") === "1");
    const cds = findCdsForOrden(rows, orden);
    if (!cds.length) {
      res.status(404).json({ error: "ORDEN_NO_ENCONTRADA", message: `La orden ${orden} no tiene CDs diligenciados en el formulario.` });
      return;
    }
    res.json({ orden, cds });
  } catch (err) {
    if (err instanceof SheetError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`WARN registro-fotografico: ${msg}`);
    res.status(502).json({ error: "SHEET_ERROR", message: "No se pudo consultar la hoja de Google. Intente de nuevo." });
  }
});
