import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { requireAuth, requirePermission } from "../auth.js";
import { prisma } from "../prisma.js";
import { getCalendarRows } from "../calendarCache.js";
import { mantenerRuta } from "../egressStats.js";
import * as XLSX from "xlsx";
import { parse as parseSync } from "csv-parse/sync";
import { parse as parseStream } from "csv-parse";
import { CargueJobStatus, Prisma, WorkOrderStatus } from "@prisma/client";
import fs from "fs";
import path from "path";
import { Readable } from "node:stream";

export const carguesRouter = Router();

const UPLOADS_DIR = path.join(process.cwd(), "uploads", "cargues");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 }
});

// Asegurar que el directorio de logs existe
const LOGS_DIR = path.join(process.cwd(), "logs");
if (!fs.existsSync(LOGS_DIR)) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

function writeLog(message: string) {
  const timestamp = new Date().toLocaleString();
  const logEntry = `[${timestamp}] ${message}\n`;
  const logPath = path.join(LOGS_DIR, "cargues.log");
  try {
    fs.appendFileSync(logPath, logEntry);
    console.log(message);
  } catch (err) {
    console.error("No se pudo escribir log:", err);
  }
}

function mapStatus(status: string | undefined): WorkOrderStatus {
  if (!status) return "ASIGNADA";
  const s = status.toUpperCase().trim();
  const mapping: Record<string, WorkOrderStatus> = {
    "FACTURADA": "FACTURADA",
    "FACTURADO": "FACTURADA",
    "GESTIONADA": "GESTIONADA",
    "GESTIONADO": "GESTIONADA",
    "EN EJECUCION": "EN_EJECUCION",
    "EN EJECUCIÓN": "EN_EJECUCION",
    "EN GESTION": "GESTIONADA",
    "EN GESTIÓN": "GESTIONADA",
    "CERRADA": "CERRADA",
    "CERRADO": "CERRADA",
    "CANCELADA": "CANCELLED",
    "CANCELADO": "CANCELLED",
    "SOLICITADA": "CREATED",
    "SOLICITADO": "CREATED",
    "ASIGNADA": "ASIGNADA",
    "ASIGNADO": "ASIGNADA"
  };
  return mapping[s] || "ASIGNADA";
}

function isTruthy(value: unknown, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

const BOGOTA_TZ = "America/Bogota";
const bogotaDateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: BOGOTA_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const bogotaTimeFmt = new Intl.DateTimeFormat("en-US", { timeZone: BOGOTA_TZ, hour: "2-digit", minute: "2-digit", hour12: false });

function normalizeHeaderKey(s: string) {
  return s
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function getRowVal(row: Record<string, unknown>, name: string) {
  const target = normalizeHeaderKey(name);
  const key = Object.keys(row).find((k) => normalizeHeaderKey(k) === target);
  return key ? row[key] : undefined;
}

function parseIntLoose(val: unknown) {
  if (val === null || val === undefined) return NaN;
  if (typeof val === "number") return Number.isFinite(val) ? Math.trunc(val) : NaN;
  const s = String(val).trim();
  if (!s) return NaN;
  const normalized = s.replace(/[^\d-]/g, "");
  const n = parseInt(normalized, 10);
  return Number.isFinite(n) ? n : NaN;
}

function pickCalendarNumbersFromRow(row: Record<string, unknown>) {
  const values = Object.values(row);
  const nums: number[] = [];
  const dayNums: number[] = [];
  for (const v of values) {
    const n = parseIntLoose(v);
    if (Number.isFinite(n)) {
      nums.push(n);
      if (n >= 1000) dayNums.push(n);
    }
  }
  if (dayNums.length >= 2) return { inicio: dayNums[0], fin: dayNums[1] };
  if (dayNums.length === 1) return { inicio: dayNums[0], fin: null };
  if (nums.length >= 2) return { inicio: nums[0], fin: nums[1] };
  if (nums.length === 1) return { inicio: nums[0], fin: null };
  return { inicio: null, fin: null };
}

function calendarKey(date: Date) {
  return date.toISOString().slice(0, 10);
}

function makeBogotaDate(year: number, month: number, day: number, hours = 0, minutes = 0, seconds = 0) {
  return new Date(Date.UTC(year, month - 1, day, hours + 5, minutes, seconds));
}

function bogotaDateKey(d: Date) {
  return bogotaDateFmt.format(d);
}

function bogotaMinutes(d: Date) {
  const parts = bogotaTimeFmt.formatToParts(d);
  const hh = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const mm = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  return hh * 60 + mm;
}

function pickBestDateByMap(raw: unknown, map: Map<string, number>) {
  const candidates = parseFlexibleDateCandidates(raw);
  for (const d of candidates) {
    if (map.has(bogotaDateKey(d))) return d;
  }
  return candidates[0] ?? null;
}

function isNotFutureDate(date: Date, now: Date) {
  return date.getTime() <= now.getTime();
}

// Fechas de texto d/m/yyyy o d-m-yyyy (con hora opcional): SIEMPRE día/mes/año.
// new Date("11/09/2026") en JavaScript lo lee como mes/día (9 de noviembre), por eso se evita.
function parseDmyText(raw: string) {
  const m = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw.trim());
  if (!m) return null;
  const day = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const year = parseInt(m[3], 10);
  const hours = m[4] ? parseInt(m[4], 10) : 0;
  const minutes = m[5] ? parseInt(m[5], 10) : 0;
  const seconds = m[6] ? parseInt(m[6], 10) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(year, month - 1, day, hours, minutes, seconds);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return d;
}

function parseFlexibleDateCandidates(val: unknown) {
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return [];
    // Excel (SheetJS) entrega la fecha/hora que se ve en la celda en los campos "locales" del Date
    // (en el servidor, UTC). Se interpreta como hora de Bogotá; si no, la hora se desfasa 5 horas
    // y las horas de madrugada caen en el día anterior.
    return [
      makeBogotaDate(val.getFullYear(), val.getMonth() + 1, val.getDate(), val.getHours(), val.getMinutes(), val.getSeconds())
    ];
  }
  if (val === null || val === undefined) return [];
  const str = String(val).trim();
  if (!str) return [];

  const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (isoDateOnly) {
    const year = parseInt(isoDateOnly[1], 10);
    const month = parseInt(isoDateOnly[2], 10);
    const day = parseInt(isoDateOnly[3], 10);
    const d = makeBogotaDate(year, month, day, 0, 0, 0);
    return Number.isNaN(d.getTime()) ? [] : [d];
  }

  const isoLocal = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(str);
  if (isoLocal && !/[zZ]|[+-]\d{2}:\d{2}$/.test(str)) {
    const year = parseInt(isoLocal[1], 10);
    const month = parseInt(isoLocal[2], 10);
    const day = parseInt(isoLocal[3], 10);
    const hours = parseInt(isoLocal[4], 10);
    const minutes = parseInt(isoLocal[5], 10);
    const seconds = isoLocal[6] ? parseInt(isoLocal[6], 10) : 0;
    const d = makeBogotaDate(year, month, day, hours, minutes, seconds);
    return Number.isNaN(d.getTime()) ? [] : [d];
  }

  const m = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})(?:,?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(str);
  if (!m) {
    const d = new Date(str);
    return Number.isNaN(d.getTime()) ? [] : [d];
  }

  const a = parseInt(m[1], 10);
  const b = parseInt(m[2], 10);
  const year = parseInt(m[3], 10);
  const hours = m[4] ? parseInt(m[4], 10) : 0;
  const minutes = m[5] ? parseInt(m[5], 10) : 0;
  const seconds = m[6] ? parseInt(m[6], 10) : 0;

  const out: Date[] = [];

  const ddmm = makeBogotaDate(year, b, a, hours, minutes, seconds);
  if (!Number.isNaN(ddmm.getTime())) out.push(ddmm);

  return out;
}

function pickBestDatePairByCalendar(
  inicioRaw: unknown,
  finRaw: unknown,
  calendarInicioMap: Map<string, number>,
  calendarFinMap: Map<string, number>
) {
  const inicioCandidates = parseFlexibleDateCandidates(inicioRaw);
  const finCandidates = parseFlexibleDateCandidates(finRaw);

  if (inicioCandidates.length === 0 || finCandidates.length === 0) {
    return { inicio: inicioCandidates[0] ?? null, fin: finCandidates[0] ?? null };
  }

  const cutoffMinutes = 17 * 60;

  let best: { inicio: Date; fin: Date } | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  let bestDias = Number.POSITIVE_INFINITY;

  for (const inicio of inicioCandidates) {
    const iKey = bogotaDateKey(inicio);
    const iNum = calendarInicioMap.get(iKey);
    if (iNum === undefined) continue;
    for (const fin of finCandidates) {
      const fKey = bogotaDateKey(fin);
      const fNum = calendarFinMap.get(fKey);
      if (fNum === undefined) continue;

      const finMinutes = bogotaMinutes(fin);
      const extraDay = finMinutes > cutoffMinutes ? 1 : 0;
      const sameDay = iKey === fKey;
      let rawDias = sameDay && finMinutes < cutoffMinutes ? 0 : fNum - iNum + extraDay;
      rawDias = Math.max(0, rawDias);
      if (rawDias > 400) continue;

      const ms = Math.abs(fin.getTime() - inicio.getTime());
      if (ms < bestMs || (ms === bestMs && rawDias < bestDias)) {
        bestMs = ms;
        bestDias = rawDias;
        best = { inicio, fin };
      }
    }
  }

  if (best) return best;
  return { inicio: inicioCandidates[0] ?? null, fin: finCandidates[0] ?? null };
}

function parseDateCandidatesWithSwap(raw: unknown) {
  const candidates = parseFlexibleDateCandidates(raw);
  if (!(raw instanceof Date) || candidates.length === 0) return candidates;
  const d = candidates[0]!;
  const key = bogotaDateKey(d);
  const [y, m, day] = key.split("-").map((v) => parseInt(v, 10));
  if (day <= 12 && m <= 12) {
    const minutes = bogotaMinutes(d);
    const hh = Math.floor(minutes / 60);
    const mm = minutes % 60;
    const swapped = makeBogotaDate(y, day, m, hh, mm, 0);
    if (!Number.isNaN(swapped.getTime())) candidates.push(swapped);
  }
  return candidates;
}

function pickBestAssignedGestionByCalendar(
  asignacionRaw: unknown,
  gestionRaw: unknown,
  calendarInicioMap: Map<string, number>,
  calendarFinMap: Map<string, number>,
  now?: Date
) {
  const aCandidates = parseDateCandidatesWithSwap(asignacionRaw);
  const gCandidates = parseDateCandidatesWithSwap(gestionRaw);

  if (aCandidates.length === 0 || gCandidates.length === 0) {
    return { asignacion: aCandidates[0] ?? null, gestion: gCandidates[0] ?? null };
  }

  // Primero se respeta la lectura original del archivo. Solo si no es válida (fecha futura, fuera
  // del calendario, gestión antes de la asignación o más de 400 días) se buscan alternativas con
  // día y mes invertidos. Antes se elegía siempre el par más cercano en el tiempo, y eso cambiaba
  // fechas que venían bien (12/02 y 12/03 pasaban a 2 y 3 de diciembre).
  {
    const a0 = aCandidates[0]!;
    const g0 = gCandidates[0]!;
    const aNum0 = calendarInicioMap.get(bogotaDateKey(a0));
    const gNum0 = calendarFinMap.get(bogotaDateKey(g0));
    const esFuturo = !!now && (!isNotFutureDate(a0, now) || !isNotFutureDate(g0, now));
    if (!esFuturo && aNum0 !== undefined && gNum0 !== undefined) {
      const diff0 = gNum0 - aNum0;
      if (diff0 >= 0 && diff0 <= 400) return { asignacion: a0, gestion: g0 };
    }
  }

  let best: { asignacion: Date; gestion: Date } | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  let bestDiff = Number.POSITIVE_INFINITY;

  for (const a of aCandidates) {
    if (now && !isNotFutureDate(a, now)) continue;
    const aNum = calendarInicioMap.get(bogotaDateKey(a));
    if (aNum === undefined) continue;
    for (const g of gCandidates) {
      if (now && !isNotFutureDate(g, now)) continue;
      const gNum = calendarFinMap.get(bogotaDateKey(g));
      if (gNum === undefined) continue;
      const diff = gNum - aNum;
      if (diff < 0 || diff > 400) continue;
      const ms = Math.abs(g.getTime() - a.getTime());
      if (ms < bestMs || (ms === bestMs && diff < bestDiff)) {
        bestMs = ms;
        bestDiff = diff;
        best = { asignacion: a, gestion: g };
      }
    }
  }

  if (best) return best;
  return { asignacion: aCandidates[0] ?? null, gestion: gCandidates[0] ?? null };
}

function pickBestSingleDateByCalendar(raw: unknown, calendarMap: Map<string, number>, now: Date) {
  const candidates = parseDateCandidatesWithSwap(raw);
  if (candidates.length === 0) return null;
  const mapped = candidates.filter((d) => calendarMap.has(bogotaDateKey(d)));
  const mappedNotFuture = mapped.find((d) => isNotFutureDate(d, now));
  if (mappedNotFuture) return mappedNotFuture;
  if (mapped.length > 0) return mapped[0]!;
  const notFuture = candidates.find((d) => isNotFutureDate(d, now));
  if (notFuture) return notFuture;
  return candidates[0]!;
}

async function createJob(input: {
  userId: string;
  type: string;
  fileName: string;
  fileMime?: string;
  fileSize?: number;
  fileBytes: Buffer;
  cleanupMissing: boolean;
}) {
  return prisma.cargueJob.create({
    data: {
      createdById: input.userId,
      type: input.type,
      fileName: input.fileName,
      fileMime: input.fileMime ?? null,
      fileSize: typeof input.fileSize === "number" ? input.fileSize : null,
      fileBytes: new Uint8Array(input.fileBytes),
      cleanupMissing: input.cleanupMissing,
      status: CargueJobStatus.QUEUED
    },
    select: { id: true }
  });
}

async function getJobForRead(jobId: string) {
  return prisma.cargueJob.findUnique({
    where: { id: jobId },
    select: {
      id: true,
      status: true,
      type: true,
      fileName: true,
      cleanupMissing: true,
      createdById: true,
      createdAt: true,
      startedAt: true,
      finishedAt: true,
      updatedAt: true,
      progressRows: true,
      progressSuccess: true,
      progressErrors: true,
      result: true,
      error: true
    }
  });
}

async function getJobForProcess(jobId: string) {
  return prisma.cargueJob.findUnique({
    where: { id: jobId },
    select: {
      id: true,
      status: true,
      type: true,
      fileName: true,
      cleanupMissing: true,
      createdById: true,
      fileBytes: true
    }
  });
}

async function claimJob(jobId: string) {
  const updated = await prisma.cargueJob.updateMany({
    where: { id: jobId, status: CargueJobStatus.QUEUED },
    data: { status: CargueJobStatus.RUNNING, startedAt: new Date() }
  });
  return updated.count === 1;
}

async function updateJobProgress(jobId: string, progress: { rows: number; success: number; errors: number }) {
  await prisma.cargueJob.update({ select: { id: true },
    where: { id: jobId },
    data: {
      progressRows: progress.rows,
      progressSuccess: progress.success,
      progressErrors: progress.errors
    }
  });
}

async function finishJob(jobId: string, input: { ok: true; result: unknown } | { ok: false; error: string }) {
  await prisma.cargueJob.update({ select: { id: true },
    where: { id: jobId },
    data: input.ok
      ? {
          status: CargueJobStatus.DONE,
          result: input.result as Prisma.InputJsonValue,
          error: null,
          finishedAt: new Date(),
          fileBytes: new Uint8Array()
        }
      : {
          status: CargueJobStatus.ERROR,
          result: Prisma.DbNull,
          error: input.error,
          finishedAt: new Date(),
          fileBytes: new Uint8Array()
        }
  });
}

const CSV_DELIMITER_CANDIDATES = [";", ",", "\t", "|"];

// Repara secuencias de UTF-8 leído como latin1 (mojibake) de 2 bytes: "Ã³" -> "ó", "Ã±" -> "ñ", etc.
// Muchos exports guardan los bytes UTF-8 como si fueran latin1 y los encabezados quedan corruptos.
function repairMojibake(text: string): string {
  return text.replace(/[\u00c2-\u00c3][\u0080-\u00bf]/g, (seq) => {
    const decoded = Buffer.from(seq, "latin1").toString("utf8");
    return decoded.includes("\uFFFD") ? seq : decoded;
  });
}

// Detecta el delimitador real del CSV (soporta TSV y el prefijo "sep=;" que agrega Excel).
function splitCsvContent(content: string): { content: string; delimiter: string } {
  const body = repairMojibake(content.replace(/^\uFEFF/, ""));
  const sepMatch = body.match(/^sep=(.)\r?\n/i);
  if (sepMatch) {
    return { content: body.slice(sepMatch[0].length), delimiter: sepMatch[1]! };
  }
  const firstLine = body.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  let delimiter = ";";
  let bestCount = 0;
  for (const candidate of CSV_DELIMITER_CANDIDATES) {
    const count = firstLine.split(candidate).length - 1;
    if (count > bestCount) {
      bestCount = count;
      delimiter = candidate;
    }
  }
  return { content: body, delimiter };
}

// Detecta si el contenido parece UTF-16 (BOM o presencia alta de bytes nulos).
function looksLikeUtf16Bytes(bytes: Buffer): boolean {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return true;
  const n = Math.min(bytes.length, 2000);
  if (n === 0) return false;
  let zeros = 0;
  for (let i = 0; i < n; i++) if (bytes[i] === 0x00) zeros++;
  return zeros / n > 0.2;
}

// Decodifica los bytes de un CSV probando codificaciones y detecta su delimitador real.
// Se validan los encabezados esperados para elegir la codificación correcta.
function decodeCsvBytes(bytes: Buffer, expectedHeader?: RegExp): { text: string; delimiter: string } {
  const candidates: BufferEncoding[] = looksLikeUtf16Bytes(bytes) ? ["utf16le", "utf8", "latin1"] : ["utf8", "utf16le", "latin1"];
  let first: { content: string; delimiter: string } | null = null;
  for (const enc of candidates) {
    const decoded = splitCsvContent(bytes.toString(enc));
    if (!first) first = decoded;
    if (!expectedHeader) return { text: decoded.content, delimiter: decoded.delimiter };
    const headerLine = decoded.content.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
    if (expectedHeader.test(headerLine)) return { text: decoded.content, delimiter: decoded.delimiter };
  }
  const fallback = first ?? splitCsvContent(bytes.toString("utf8"));
  return { text: fallback.content, delimiter: fallback.delimiter };
}

async function loadRowsFromFile(input: { filePath: string; fileName: string; type: string }) {
  let data: Record<string, unknown>[] = [];
  const lowerName = String(input.fileName ?? "").trim().toLowerCase();
  if (lowerName.endsWith(".csv")) {
    const normalizeKey = (value: string) =>
      value
        .split("\u0000")
        .join("")
        .trim()
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
    const hasCodigoColumn = (rows: Record<string, unknown>[]) =>
      rows.length > 0 && Object.keys(rows[0] ?? {}).some((k) => normalizeKey(k) === "codigo");
    const sanitizeRows = (rows: Record<string, unknown>[]) =>
      rows.map((r) => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r)) {
          const nk = String(k).split("\u0000").join("").trim();
          out[nk] = typeof v === "string" ? v.split("\u0000").join("") : v;
        }
        return out;
      });
    const parseContent = (content: string, delimiter: string) =>
      parseSync(content, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        delimiter,
        bom: true,
        relax_column_count: true
      }) as Record<string, unknown>[];
    const bytes = fs.readFileSync(input.filePath);
    const looksUtf16 =
      (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (() => {
        const n = Math.min(bytes.length, 2000);
        if (n === 0) return false;
        let zeros = 0;
        for (let i = 0; i < n; i++) if (bytes[i] === 0x00) zeros++;
        return zeros / n > 0.2;
      })();
    const encodings: BufferEncoding[] = looksUtf16 ? ["utf16le", "utf8", "latin1"] : ["utf8", "utf16le", "latin1"];
    let lastErr: unknown;
    let parsedOk = false;
    for (const enc of encodings) {
      try {
        const { content, delimiter } = splitCsvContent(bytes.toString(enc));
        const parsed = sanitizeRows(parseContent(content, delimiter));
        if (parsed.length === 0) {
          data = [];
          lastErr = null;
          parsedOk = true;
          break;
        }
        if (input.type === "ACTIVIDADES_BAREMO" && !hasCodigoColumn(parsed)) {
          lastErr = new Error(
            `No se encontró la columna "Código" (delimitador detectado: ${
              delimiter === "\t" ? "TAB" : delimiter
            }). Encabezados detectados: ${Object.keys(parsed[0] ?? {}).join(", ") || "(ninguno)"}`
          );
          continue;
        }
        data = parsed;
        lastErr = null;
        parsedOk = true;
        writeLog(
          `INFO: CSV ${input.fileName} leído (${parsed.length} filas, delimitador: ${
            delimiter === "\t" ? "TAB" : delimiter
          }, encabezados: ${Object.keys(parsed[0] ?? {}).join(", ") || "(ninguno)"})`
        );
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!parsedOk) {
      const err = lastErr ?? new Error("No se pudo leer el CSV");
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      writeLog(`ERROR: No se pudo leer CSV (${input.fileName}): ${msg}`);
      throw err;
    }
  } else {
    const buffer = fs.readFileSync(input.filePath);
    const workbook = XLSX.read(buffer, { type: "buffer", cellDates: true });
    const sheet = workbook.Sheets[workbook.SheetNames[0]]!;
    const rawData = XLSX.utils.sheet_to_json(sheet, { defval: "", raw: true }) as Record<string, unknown>[];
    const formattedData = XLSX.utils.sheet_to_json(sheet, {
      defval: "",
      raw: false,
      dateNF: "dd/mm/yyyy hh:mm:ss"
    }) as Record<string, unknown>[];
    const normalizeKey = (value: string) =>
      value
        .trim()
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
    const isDateKey = (key: string) => {
      const k = normalizeKey(key);
      return k.includes("fecha") || k === "fecha_inicio" || k === "fecha_fin";
    };
    const looksLikeDate = (s: string) =>
      /^(\d{4})-(\d{2})-(\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/.test(s) ||
      /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,?\s*\d{1,2}:\d{2}(?::\d{2})?)?$/.test(s);
    for (let i = 0; i < rawData.length; i++) {
      const r = rawData[i]!;
      const f = formattedData[i] ?? {};
      for (const key of Object.keys(r)) {
        if (!isDateKey(key)) continue;
        const fv = f[key];
        if (typeof fv !== "string") continue;
        const s = fv.trim();
        if (!s) continue;
        if (!looksLikeDate(s)) continue;
        r[key] = s;
      }
    }
    data = rawData;
  }
  return data;
}

async function loadRowsFromBytes(input: { fileName: string; type: string; bytes: Buffer }) {
  let data: Record<string, unknown>[] = [];
  const lowerName = String(input.fileName ?? "").trim().toLowerCase();
  if (lowerName.endsWith(".csv")) {
    const normalizeKey = (value: string) =>
      value
        .split("\u0000")
        .join("")
        .trim()
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
    const hasCodigoColumn = (rows: Record<string, unknown>[]) =>
      rows.length > 0 && Object.keys(rows[0] ?? {}).some((k) => normalizeKey(k) === "codigo");
    const sanitizeRows = (rows: Record<string, unknown>[]) =>
      rows.map((r) => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r)) {
          const nk = String(k).split("\u0000").join("").trim();
          out[nk] = typeof v === "string" ? v.split("\u0000").join("") : v;
        }
        return out;
      });
    const parseContent = (content: string, delimiter: string) =>
      parseSync(content, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        delimiter,
        bom: true,
        relax_column_count: true
      }) as Record<string, unknown>[];
    const bytes = input.bytes;
    const looksUtf16 =
      (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (() => {
        const n = Math.min(bytes.length, 2000);
        if (n === 0) return false;
        let zeros = 0;
        for (let i = 0; i < n; i++) if (bytes[i] === 0x00) zeros++;
        return zeros / n > 0.2;
      })();
    const encodings: BufferEncoding[] = looksUtf16 ? ["utf16le", "utf8", "latin1"] : ["utf8", "utf16le", "latin1"];
    let lastErr: unknown;
    let parsedOk = false;
    for (const enc of encodings) {
      try {
        const { content, delimiter } = splitCsvContent(bytes.toString(enc));
        const parsed = sanitizeRows(parseContent(content, delimiter));
        if (parsed.length === 0) {
          data = [];
          lastErr = null;
          parsedOk = true;
          break;
        }
        if (input.type === "ACTIVIDADES_BAREMO" && !hasCodigoColumn(parsed)) {
          lastErr = new Error(
            `No se encontró la columna "Código" (delimitador detectado: ${
              delimiter === "\t" ? "TAB" : delimiter
            }). Encabezados detectados: ${Object.keys(parsed[0] ?? {}).join(", ") || "(ninguno)"}`
          );
          continue;
        }
        data = parsed;
        lastErr = null;
        parsedOk = true;
        writeLog(
          `INFO: CSV ${input.fileName} leído (${parsed.length} filas, delimitador: ${
            delimiter === "\t" ? "TAB" : delimiter
          }, encabezados: ${Object.keys(parsed[0] ?? {}).join(", ") || "(ninguno)"})`
        );
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!parsedOk) {
      const err = lastErr ?? new Error("No se pudo leer el CSV");
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      writeLog(`ERROR: No se pudo leer CSV (${input.fileName}): ${msg}`);
      throw err;
    }
  } else {
    const workbook = XLSX.read(input.bytes, { type: "buffer", cellDates: true });
    const sheet = workbook.Sheets[workbook.SheetNames[0]]!;
    const rawData = XLSX.utils.sheet_to_json(sheet, { defval: "", raw: true }) as Record<string, unknown>[];
    const formattedData = XLSX.utils.sheet_to_json(sheet, {
      defval: "",
      raw: false,
      dateNF: "dd/mm/yyyy hh:mm:ss"
    }) as Record<string, unknown>[];
    const normalizeKey = (value: string) =>
      value
        .trim()
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
    const isDateKey = (key: string) => {
      const k = normalizeKey(key);
      return k.includes("fecha") || k === "fecha_inicio" || k === "fecha_fin";
    };
    const looksLikeDate = (s: string) =>
      /^(\d{4})-(\d{2})-(\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/.test(s) ||
      /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,?\s*\d{1,2}:\d{2}(?::\d{2})?)?$/.test(s);
    for (let i = 0; i < rawData.length; i++) {
      const r = rawData[i]!;
      const f = formattedData[i] ?? {};
      for (const key of Object.keys(r)) {
        if (!isDateKey(key)) continue;
        const fv = f[key];
        if (typeof fv !== "string") continue;
        const s = fv.trim();
        if (!s) continue;
        if (!looksLikeDate(s)) continue;
        r[key] = s;
      }
    }
    data = rawData;
  }
  return data;
}

// Fila del cargue de actualización ya normalizada, lista para escribir.
type ActualizacionParsedRow = {
  rowLabel: number;
  code: string;
  status: WorkOrderStatus;
  gestorCc: string | null;
  gestorNombre: string | null;
  tipoIncremento: string;
  oportunidad: string | null;
  ansOportunidad: number | null;
  assignedAtUpdate: Date | undefined;
  gestionAtUpdate: Date | null | undefined;
};

// Filas por bloque para cargar las órdenes actuales y comparar antes de escribir.
const ACTUALIZACION_BATCH = 1000;

// Escribe un bloque de filas del cargue de actualización:
// - carga en bloque las órdenes existentes y las novedades abiertas (una consulta por bloque),
// - compara cada fila contra lo que ya está en la base de datos,
// - omite (sin escritura ni historial) las filas que no tienen cambios y continúa con la siguiente,
// - escribe con upsert únicamente las filas que sí cambian.
async function writeActualizacionRows(input: {
  rows: ActualizacionParsedRow[];
  userId: string;
  now: Date;
}): Promise<{ written: number; skipped: number; errors: number; errorDetails: string[] }> {
  const errorDetails: string[] = [];
  let written = 0;
  let skipped = 0;
  if (input.rows.length === 0) return { written, skipped, errors: 0, errorDetails };

  const codes = Array.from(new Set(input.rows.map((r) => r.code)));

  const existingByCode = new Map<
    string,
    {
      id: string;
      status: WorkOrderStatus;
      gestorCc: string | null;
      gestorNombre: string | null;
      tipoIncremento: string | null;
      oportunidad: string | null;
      ansOportunidad: number | null;
      assignedAt: Date | null;
      gestionAt: Date | null;
      estadoSecundario: string | null;
    }
  >();
  for (let i = 0; i < codes.length; i += 2000) {
    const found = await prisma.workOrder.findMany({
      where: { code: { in: codes.slice(i, i + 2000) } },
      select: {
        id: true,
        code: true,
        status: true,
        gestorCc: true,
        gestorNombre: true,
        tipoIncremento: true,
        oportunidad: true,
        ansOportunidad: true,
        assignedAt: true,
        gestionAt: true,
        estadoSecundario: true
      }
    });
    for (const f of found) existingByCode.set(f.code, f);
  }

  const openNovedadesByOrderId = new Map<string, number>();
  const existingIds = Array.from(existingByCode.values()).map((o) => o.id);
  for (let i = 0; i < existingIds.length; i += 2000) {
    const grouped = await prisma.novedad.groupBy({
      by: ["workOrderId"],
      where: { workOrderId: { in: existingIds.slice(i, i + 2000) }, fechaFin: null },
      _count: { _all: true }
    });
    for (const g of grouped) openNovedadesByOrderId.set(g.workOrderId, g._count._all);
  }

  // Regla: este cargue no cambia el estado de una orden DEVUELTA, en pausa (ON_HOLD) o con
  // novedades abiertas en el sistema. DEVUELTA solo la libera el cargue de devoluciones;
  // las pausas y novedades solo se cambian desde el sistema.
  const sameDate = (a: Date | null, b: Date | null | undefined) => {
    if (a === null && (b === null || b === undefined)) return true;
    if (a === null || b === null || b === undefined) return false;
    return a.getTime() === b.getTime();
  };

  for (const row of input.rows) {
    try {
      const existing = existingByCode.get(row.code);

      let lockStatus = false;
      if (existing) {
        if (existing.status === "DEVUELTA") {
          lockStatus = true;
        } else if (existing.status === "ON_HOLD") {
          lockStatus = true;
        } else {
          lockStatus = (openNovedadesByOrderId.get(existing.id) ?? 0) > 0;
        }
      }

      if (existing) {
        const finalStatus = lockStatus ? existing.status : row.status;
        const statusChanged = existing.status !== finalStatus;
        const estadoSecundarioChange = !lockStatus && existing.estadoSecundario !== null;
        const assignedAtChange =
          row.assignedAtUpdate !== undefined && !sameDate(existing.assignedAt, row.assignedAtUpdate);
        const gestionAtChange =
          !lockStatus && row.gestionAtUpdate !== undefined && !sameDate(existing.gestionAt, row.gestionAtUpdate);
        const scalarChanged =
          existing.gestorCc !== row.gestorCc ||
          existing.gestorNombre !== row.gestorNombre ||
          existing.tipoIncremento !== row.tipoIncremento ||
          existing.oportunidad !== row.oportunidad ||
          existing.ansOportunidad !== row.ansOportunidad;

        // La fila no tiene cambios: se omite y se continúa con la siguiente.
        if (!statusChanged && !estadoSecundarioChange && !assignedAtChange && !gestionAtChange && !scalarChanged) {
          skipped++;
          continue;
        }
      }

      const statusAllowsGestionAt = row.status === "GESTIONADA" || row.status === "FACTURADA" || row.status === "CERRADA";

      await prisma.workOrder.upsert({ select: { id: true },
        where: { code: row.code },
        update: {
          gestorCc: row.gestorCc || null,
          gestorNombre: row.gestorNombre || null,
          tipoIncremento: row.tipoIncremento,
          oportunidad: row.oportunidad,
          ansOportunidad: row.ansOportunidad,
          status: lockStatus ? existing!.status : row.status,
          estadoSecundario: lockStatus ? undefined : null,
          assignedAt: row.assignedAtUpdate,
          gestionAt: lockStatus ? undefined : row.gestionAtUpdate,
          updatedAt: input.now,
          lastStatusChangeAt: lockStatus ? undefined : input.now
        },
        create: {
          code: row.code,
          title: `Orden ${row.code}`,
          description: "",
          gestorCc: row.gestorCc || null,
          gestorNombre: row.gestorNombre || null,
          tipoIncremento: row.tipoIncremento,
          oportunidad: row.oportunidad,
          ansOportunidad: row.ansOportunidad,
          status: row.status,
          estadoSecundario: null,
          assignedAt: row.assignedAtUpdate ?? null,
          gestionAt: statusAllowsGestionAt ? row.gestionAtUpdate ?? null : null,
          createdById: input.userId,
          lastStatusChangeAt: input.now
        }
      });
      written++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      errorDetails.push(`Error en fila ${row.rowLabel}: ${msg}`);
    }
  }

  return { written, skipped, errors: errorDetails.length, errorDetails };
}

async function processActualizacionCsvFile(input: {
  fileBytes: Buffer;
  userId: string;
  cleanupMissing: boolean;
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  const now = new Date();
  let successCount = 0;
  let skippedCount = 0;
  let errorCount = 0;
  const rowErrors: string[] = [];
  let pending: ActualizacionParsedRow[] = [];
  const flush = async () => {
    if (pending.length === 0) return;
    const res = await writeActualizacionRows({ rows: pending, userId: input.userId, now });
    successCount += res.written;
    skippedCount += res.skipped;
    errorCount += res.errors;
    rowErrors.push(...res.errorDetails);
    pending = [];
  };
  const codigosEnArchivo = input.cleanupMissing ? new Set<string>() : null;

  const calendarRows = await getCalendarRows();
  const getPureDateKey = (d: Date) => {
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };

  const calendarInicioMap = new Map<string, number>();
  const calendarFinMap = new Map<string, number>();
  for (const r of calendarRows) {
    const key = getPureDateKey(r.date);
    calendarInicioMap.set(key, r.dayNumber);
    calendarFinMap.set(key, r.dayNumberFin ?? r.dayNumber);
  }

  const { text: csvText, delimiter } = decodeCsvBytes(input.fileBytes, /orden/i);
  const headerLine = csvText.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  writeLog(`INFO: CSV Actualización - delimitador detectado: ${delimiter === "\t" ? "TAB" : delimiter}. Encabezado: ${headerLine}`);

  const parser = parseStream({
    columns: true,
    skip_empty_lines: true,
    trim: true,
    delimiter,
    bom: true,
    relax_column_count: true
  });

  const fileStream = Readable.from([csvText]);
  fileStream.on("error", (err) => {
    parser.destroy(err);
  });
  const stream = fileStream.pipe(parser);

  let i = 0;
  let missingCodeCount = 0;
  for await (const row of stream as unknown as AsyncIterable<Record<string, unknown>>) {
    i++;
    try {
      const getVal = (name: string) => {
        const key = Object.keys(row).find((k) => k.trim().toLowerCase() === name.toLowerCase());
        return key ? row[key] : undefined;
      };

      const rawCode = (getVal("Orden de trabajo") || getVal("Orden"))?.toString().trim();
      const code = rawCode;
      if (!code) {
        missingCodeCount++;
        continue;
      }

      if (codigosEnArchivo) codigosEnArchivo.add(code);

      const rawStatus = getVal("Estado")?.toString().trim().toUpperCase() || "";
      const orderNum = parseInt(code.replace(/\D/g, ""));
      const validStatuses = [
        "FACTURADA",
        "FACTURADO",
        "GESTIONADA",
        "GESTIONADO",
        "EN EJECUCION",
        "EN EJECUCIÓN",
        "EN GESTION",
        "EN GESTIÓN",
        "CERRADA",
        "CERRADO",
        "ASIGNADA",
        "ASIGNADO"
      ];

      if (isNaN(orderNum) || orderNum <= 3000000) continue;

      if (rawStatus === "CANCELADA" || rawStatus === "CANCELADO" || rawStatus === "SOLICITADA" || rawStatus === "SOLICITADO") {
        await prisma.workOrder.deleteMany({ where: { code } });
        continue;
      }

      if (!validStatuses.includes(rawStatus)) continue;

      const status = mapStatus(getVal("Estado")?.toString());
      const gestorCc = getVal("Cedula Gestor")?.toString().trim();
      const gestorNombre = getVal("Gestor")?.toString().trim();
      const rawTipoIncremento = getVal("Tipo Incremento")?.toString().trim().toUpperCase();
      const origen = getVal("Origen")?.toString().trim() || "";
      const nivelTension = getVal("Nivel Tensión")?.toString().trim() || "";

      let tipoIncremento = "Gestion";
      if (rawTipoIncremento === "P") tipoIncremento = "Parametrico";
      else if (rawTipoIncremento === "S") tipoIncremento = "Estructural";
      else tipoIncremento = "Gestion";

      const concatKey = `${origen}${tipoIncremento}${nivelTension}`;
      const mapOportunidad: Record<string, string> = {
        "Activos Nuevos Alta Tensión (AT)EstructuralAT": "AT_05",
        "Actualización Centro de ControlEstructuralAT": "AT_07",
        "Actualización LidarEstructuralAT": "AT_05",
        "Cambio de PropiedadParametricoAT": "AT_13",
        "CumplimentaciónEstructuralAT": "AT_09",
        "Enel X - ALUMBRADO PÚBLICOEstructuralAT": "AT_07",
        "InconsistenciaEstructuralAT": "AT_07",
        "Incremento por EmergenciasEstructuralAT": "AT_11",
        "Incremento por PDL/PSTEstructuralAT": "AT_05",
        "Activos Nuevos Alta Tensión (AT)ParametricoAT": "AT_06",
        "Actualización Centro de ControlParametricoAT": "AT_08",
        "Actualización LidarParametricoAT": "AT_06",
        "CumplimentaciónParametricoAT": "AT_10",
        "Enel X - ALUMBRADO PÚBLICOParametricoAT": "AT_08",
        "InconsistenciaParametricoAT": "AT_08",
        "Incremento por EmergenciasParametricoAT": "AT_12",
        "Incremento por PDL/PSTParametricoAT": "AT_06",
        "LevantamientoGestionAT": "AT_02",
        "Actualización Centro de ControlGestionBT": "BT_03",
        "Actualización LidarGestionBT": "BT_02",
        "Cambio de PropiedadGestionBT": "BT_02",
        "CumplimentaciónGestionBT": "BT_04",
        "Enel X - ALUMBRADO PÚBLICOGestionBT": "BT_03",
        "InconsistenciaGestionBT": "BT_03",
        "Incremento por EmergenciasGestionBT": "BT_05",
        "Incremento por PDL/PSTGestionBT": "BT_02",
        "Actualización Centro de ControlGestionMT": "MT_07",
        "Actualización LidarGestionMT": "MT_06",
        "Cambio de PropiedadGestionMT": "MT_10",
        "CumplimentaciónGestionMT": "MT_08",
        "Enel X - ALUMBRADO PÚBLICOGestionMT": "MT_07",
        "InconsistenciaGestionMT": "MT_07",
        "Incremento por EmergenciasGestionMT": "MT_09",
        "Incremento por PDL/PSTGestionMT": "MT_06",
        "LevantamientoUrbanoMT": "MT_02",
        "LevantamientoRuralMT": "MT_03",
        "LevantamientoAT": "AT_01",
        "ActualizacionAT": "AT_04",
        "ActualizacionBT": "BT_01",
        "LevantamientoMT": "MT_01",
        "ActualizacionMT": "MT_05",
        "Incrementos Ex PostGestionMT": "MT_09",
        "Incrementos Ex PostGestionBT": "BT_05",
        "Actualización TLCGestionMT": "MT_09"
      };
      const oportunidad = mapOportunidad[concatKey] || null;

      const mapAns: Record<string, number> = {
        AT_01: 4,
        AT_02: 14,
        AT_03: 10,
        AT_04: 1,
        AT_05: 10,
        AT_06: 5,
        AT_07: 10,
        AT_08: 5,
        AT_09: 5,
        AT_10: 5,
        AT_11: 5,
        AT_12: 3,
        AT_13: 5,
        AT_14: 5,
        BT_01: 1,
        BT_02: 3,
        BT_03: 3,
        BT_04: 4,
        BT_05: 3,
        BT_06: 4,
        MT_01: 4,
        MT_02: 4,
        MT_03: 8,
        MT_04: 5,
        MT_05: 1,
        MT_06: 3,
        MT_07: 3,
        MT_08: 4,
        MT_09: 3,
        MT_10: 5,
        MT_11: 4
      };
      const ansOportunidad = oportunidad ? mapAns[oportunidad] : null;

      const fechaAsignacionVal = getVal("Fecha Asignacion") || getVal("Fecha Asignación");
      const fechaGestionVal = getVal("Fecha Gestion") || getVal("Fecha Gestión");

      let assignedAt: Date | null = null;
      let gestionAt: Date | null = null;
      if (fechaAsignacionVal && fechaGestionVal) {
        const picked = pickBestAssignedGestionByCalendar(fechaAsignacionVal, fechaGestionVal, calendarInicioMap, calendarFinMap, now);
        assignedAt = picked.asignacion;
        gestionAt = picked.gestion;
      } else {
        assignedAt = fechaAsignacionVal ? pickBestSingleDateByCalendar(fechaAsignacionVal, calendarInicioMap, now) : null;
        gestionAt = fechaGestionVal ? pickBestSingleDateByCalendar(fechaGestionVal, calendarFinMap, now) : null;
      }

      const assignedAtUpdate = assignedAt && isNotFutureDate(assignedAt, now) ? assignedAt : undefined;
      const statusAllowsGestionAt = status === "GESTIONADA" || status === "FACTURADA" || status === "CERRADA";
      const gestionAtUpdate =
        statusAllowsGestionAt && gestionAt && isNotFutureDate(gestionAt, now) ? gestionAt : statusAllowsGestionAt ? undefined : null;

      pending.push({
        rowLabel: i,
        code,
        status,
        gestorCc: gestorCc || null,
        gestorNombre: gestorNombre || null,
        tipoIncremento,
        oportunidad,
        ansOportunidad,
        assignedAtUpdate,
        gestionAtUpdate
      });
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i}: ${msg}`);
    }

    if (pending.length >= ACTUALIZACION_BATCH) {
      await flush();
    }

    if (i % 2000 === 0) {
      writeLog(`INFO: Progreso ACTUALIZACION filas=${i} exitos=${successCount} omitidas=${skippedCount} errores=${errorCount}`);
      if (input.onProgress) {
        await input.onProgress({ rows: i, success: successCount, errors: errorCount });
      }
    }
  }

  await flush();

  if (input.cleanupMissing) {
    const result = await prisma.workOrder.deleteMany({
      where: {
        code: { notIn: Array.from(codigosEnArchivo ?? []) as string[] },
        status: { not: "DEVUELTA" }
      }
    });
    writeLog(`INFO: Eliminadas ${result.count} órdenes que no estaban en el archivo de actualización`);
  }

  writeLog(`INFO: Finalizado. Filas leídas=${i}, Actualizadas=${successCount}, Sin cambios=${skippedCount}, Errores=${errorCount}`);
  if (input.onProgress) {
    await input.onProgress({ rows: i, success: successCount, errors: errorCount });
  }

  // Diagnóstico visible: evita que un CSV mal delimitado/encabezado termine "en éxito" sin procesar nada.
  const delimiterLabel = delimiter === "\t" ? "TAB" : delimiter;
  let message = `Procesados: ${successCount} actualizados, ${skippedCount} sin cambios, ${errorCount} errores`;
  if (i === 0) {
    message = `No se leyeron filas del CSV. Delimitador detectado: "${delimiterLabel}". Encabezado: ${headerLine || "(vacío)"}`;
    rowErrors.push(message);
  } else if (missingCodeCount === i) {
    message = `Se leyeron ${i} filas pero ninguna tiene la columna "Orden de trabajo". Delimitador detectado: "${delimiterLabel}". Encabezado: ${headerLine || "(vacío)"}`;
    rowErrors.push(message);
  }

  return {
    message,
    count: successCount,
    skipped: skippedCount,
    errors: errorCount,
    errorDetails: rowErrors
  };
}

async function processActualizacion(input: {
  data: Record<string, unknown>[];
  userId: string;
  cleanupMissing: boolean;
}) {
  const now = new Date();
  let successCount = 0;
  let skippedCount = 0;
  let errorCount = 0;
  const rowErrors: string[] = [];
  let pending: ActualizacionParsedRow[] = [];
  const flush = async () => {
    if (pending.length === 0) return;
    const res = await writeActualizacionRows({ rows: pending, userId: input.userId, now });
    successCount += res.written;
    skippedCount += res.skipped;
    errorCount += res.errors;
    rowErrors.push(...res.errorDetails);
    pending = [];
  };

  if (input.data.length > 0) {
    writeLog(`INFO: Primera fila de datos (claves): ${Object.keys(input.data[0]).join(", ")}`);
  }

  const codigosEnArchivo = new Set<string>();

  const calendarRows = await getCalendarRows();
  const calendarInicioMap = new Map<string, number>();
  const calendarFinMap = new Map<string, number>();
  for (const r of calendarRows) {
    const key = calendarKey(r.date);
    calendarInicioMap.set(key, r.dayNumber);
    calendarFinMap.set(key, r.dayNumberFin ?? r.dayNumber);
  }

  for (let i = 0; i < input.data.length; i++) {
    const row = input.data[i];
    try {
      const getVal = (name: string) => {
        const key = Object.keys(row).find((k) => k.trim().toLowerCase() === name.toLowerCase());
        return key ? row[key] : undefined;
      };

      const rawCode = (getVal("Orden de trabajo") || getVal("Orden"))?.toString().trim();
      const code = rawCode;

      if (!code) {
        writeLog(`WARN: Fila ${i + 1} sin 'Orden de trabajo'`);
        continue;
      }

      codigosEnArchivo.add(code);

      const rawStatus = getVal("Estado")?.toString().trim().toUpperCase() || "";

      const orderNum = parseInt(code.replace(/\D/g, ""));
      const validStatuses = [
        "FACTURADA",
        "FACTURADO",
        "GESTIONADA",
        "GESTIONADO",
        "EN EJECUCION",
        "EN EJECUCIÓN",
        "EN GESTION",
        "EN GESTIÓN",
        "CERRADA",
        "CERRADO",
        "ASIGNADA",
        "ASIGNADO"
      ];

      if (isNaN(orderNum) || orderNum <= 3000000) {
        writeLog(`INFO: Omitiendo fila ${i + 1} (Orden ${code}) por ser <= 3000000`);
        continue;
      }

      if (rawStatus === "CANCELADA" || rawStatus === "CANCELADO" || rawStatus === "SOLICITADA" || rawStatus === "SOLICITADO") {
        await prisma.workOrder.deleteMany({ where: { code } });
        writeLog(`INFO: Eliminando Orden ${code} por estado: ${rawStatus}`);
        continue;
      }

      if (!validStatuses.includes(rawStatus)) {
        writeLog(`INFO: Omitiendo fila ${i + 1} (Orden ${code}) por estado no permitido: ${rawStatus}`);
        continue;
      }

      const status = mapStatus(getVal("Estado")?.toString());
      const gestorCc = getVal("Cedula Gestor")?.toString().trim();
      const gestorNombre = getVal("Gestor")?.toString().trim();
      const rawTipoIncremento = getVal("Tipo Incremento")?.toString().trim().toUpperCase();
      const origen = getVal("Origen")?.toString().trim() || "";
      const nivelTension = getVal("Nivel Tensión")?.toString().trim() || "";

      let tipoIncremento = "Gestion";
      if (rawTipoIncremento === "P") {
        tipoIncremento = "Parametrico";
      } else if (rawTipoIncremento === "S") {
        tipoIncremento = "Estructural";
      } else if (
        !rawTipoIncremento ||
        rawTipoIncremento === "SENDA" ||
        rawTipoIncremento === "ACTUALIZACIÓN" ||
        rawTipoIncremento === "ACTUALIZACION"
      ) {
        tipoIncremento = "Gestion";
      } else {
        tipoIncremento = "Gestion";
      }

      const concatKey = `${origen}${tipoIncremento}${nivelTension}`;
      const mapOportunidad: Record<string, string> = {
        "Activos Nuevos Alta Tensión (AT)EstructuralAT": "AT_05",
        "Actualización Centro de ControlEstructuralAT": "AT_07",
        "Actualización LidarEstructuralAT": "AT_05",
        "Cambio de PropiedadParametricoAT": "AT_13",
        "CumplimentaciónEstructuralAT": "AT_09",
        "Enel X - ALUMBRADO PÚBLICOEstructuralAT": "AT_07",
        "InconsistenciaEstructuralAT": "AT_07",
        "Incremento por EmergenciasEstructuralAT": "AT_11",
        "Incremento por PDL/PSTEstructuralAT": "AT_05",
        "Activos Nuevos Alta Tensión (AT)ParametricoAT": "AT_06",
        "Actualización Centro de ControlParametricoAT": "AT_08",
        "Actualización LidarParametricoAT": "AT_06",
        "CumplimentaciónParametricoAT": "AT_10",
        "Enel X - ALUMBRADO PÚBLICOParametricoAT": "AT_08",
        "InconsistenciaParametricoAT": "AT_08",
        "Incremento por EmergenciasParametricoAT": "AT_12",
        "Incremento por PDL/PSTParametricoAT": "AT_06",
        "LevantamientoGestionAT": "AT_02",
        "Actualización Centro de ControlGestionBT": "BT_03",
        "Actualización LidarGestionBT": "BT_02",
        "Cambio de PropiedadGestionBT": "BT_02",
        "CumplimentaciónGestionBT": "BT_04",
        "Enel X - ALUMBRADO PÚBLICOGestionBT": "BT_03",
        "InconsistenciaGestionBT": "BT_03",
        "Incremento por EmergenciasGestionBT": "BT_05",
        "Incremento por PDL/PSTGestionBT": "BT_02",
        "Actualización Centro de ControlGestionMT": "MT_07",
        "Actualización LidarGestionMT": "MT_06",
        "Cambio de PropiedadGestionMT": "MT_10",
        "CumplimentaciónGestionMT": "MT_08",
        "Enel X - ALUMBRADO PÚBLICOGestionMT": "MT_07",
        "InconsistenciaGestionMT": "MT_07",
        "Incremento por EmergenciasGestionMT": "MT_09",
        "Incremento por PDL/PSTGestionMT": "MT_06",
        "LevantamientoUrbanoMT": "MT_02",
        "LevantamientoRuralMT": "MT_03",
        "LevantamientoAT": "AT_01",
        "ActualizacionAT": "AT_04",
        "ActualizacionBT": "BT_01",
        "LevantamientoMT": "MT_01",
        "ActualizacionMT": "MT_05",
        "Incrementos Ex PostGestionMT": "MT_09",
        "Incrementos Ex PostGestionBT": "BT_05",
        "Actualización TLCGestionMT": "MT_09"
      };
      const oportunidad = mapOportunidad[concatKey] || null;

      const mapAns: Record<string, number> = {
        AT_01: 4,
        AT_02: 14,
        AT_03: 10,
        AT_04: 1,
        AT_05: 10,
        AT_06: 5,
        AT_07: 10,
        AT_08: 5,
        AT_09: 5,
        AT_10: 5,
        AT_11: 5,
        AT_12: 3,
        AT_13: 5,
        AT_14: 5,
        BT_01: 1,
        BT_02: 3,
        BT_03: 3,
        BT_04: 4,
        BT_05: 3,
        BT_06: 4,
        MT_01: 4,
        MT_02: 4,
        MT_03: 8,
        MT_04: 5,
        MT_05: 1,
        MT_06: 3,
        MT_07: 3,
        MT_08: 4,
        MT_09: 3,
        MT_10: 5,
        MT_11: 4
      };
      const ansOportunidad = oportunidad ? mapAns[oportunidad] : null;

      const fechaAsignacionVal = getVal("Fecha Asignacion") || getVal("Fecha Asignación");
      const fechaGestionVal = getVal("Fecha Gestion") || getVal("Fecha Gestión");

      let assignedAt: Date | null = null;
      let gestionAt: Date | null = null;
      if (fechaAsignacionVal && fechaGestionVal) {
        const picked = pickBestAssignedGestionByCalendar(fechaAsignacionVal, fechaGestionVal, calendarInicioMap, calendarFinMap, now);
        assignedAt = picked.asignacion;
        gestionAt = picked.gestion;
      } else {
        assignedAt = fechaAsignacionVal ? pickBestSingleDateByCalendar(fechaAsignacionVal, calendarInicioMap, now) : null;
        gestionAt = fechaGestionVal ? pickBestSingleDateByCalendar(fechaGestionVal, calendarFinMap, now) : null;
      }

      const assignedAtUpdate = assignedAt && isNotFutureDate(assignedAt, now) ? assignedAt : undefined;
      const statusAllowsGestionAt = status === "GESTIONADA" || status === "FACTURADA" || status === "CERRADA";
      const gestionAtUpdate =
        statusAllowsGestionAt && gestionAt && isNotFutureDate(gestionAt, now) ? gestionAt : statusAllowsGestionAt ? undefined : null;

      pending.push({
        rowLabel: i + 1,
        code,
        status,
        gestorCc: gestorCc || null,
        gestorNombre: gestorNombre || null,
        tipoIncremento,
        oportunidad,
        ansOportunidad,
        assignedAtUpdate,
        gestionAtUpdate
      });
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i + 1}: ${msg}`);
    }

    if (pending.length >= ACTUALIZACION_BATCH) {
      await flush();
    }
  }

  await flush();

  if (input.cleanupMissing) {
    try {
      const result = await prisma.workOrder.deleteMany({
        where: {
          code: { notIn: Array.from(codigosEnArchivo) as string[] },
          status: { not: "DEVUELTA" }
        }
      });
      writeLog(`INFO: Eliminadas ${result.count} órdenes que no estaban en el archivo de actualización`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      writeLog(`ERROR al limpiar órdenes antiguas: ${msg}`);
    }
  }

  writeLog(`INFO: Finalizado. Actualizadas: ${successCount}, Sin cambios: ${skippedCount}, Errores: ${errorCount}`);
  return {
    message: `Procesados: ${successCount} actualizados, ${skippedCount} sin cambios, ${errorCount} errores`,
    count: successCount,
    skipped: skippedCount,
    errors: errorCount,
    errorDetails: rowErrors,
    columns: input.data.length > 0 ? Object.keys(input.data[0]) : []
  };
}

async function processDevolucionesJob(input: {
  data: Record<string, unknown>[];
  userId: string;
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let deletedCount = 0;
  let updatedCount = 0;
  let ignoredCount = 0;
  let liberadasCount = 0;
  // La liberación solo aplica si el archivo trae la columna "Estado secundario".
  const fileHasEstadoCol = input.data.some((r) =>
    Object.keys(r).some((k) => {
      const n = k.trim().toLowerCase();
      return n === "estado secundario" || n === "estado secundarios";
    })
  );
  const rowErrors: string[] = [];
  const debugSample: Array<{
    fila: number;
    orden: string;
    motivo: string;
    fechaDevolucion: string;
    fechaRespuesta: string;
    devKey: string;
    resKey: string;
    devEnCalendar: boolean;
    resEnCalendar: boolean;
  }> = [];

  const asRawStr = (v: unknown) => {
    if (v instanceof Date) return v.toISOString();
    return String(v ?? "");
  };

  const calendar = await prisma.calendar.findMany();
  const calendarInicioMap = new Map<string, number>();
  const calendarFinMap = new Map<string, number>();
  const finNumberToDate = new Map<number, string>();
  calendar.forEach((c) => {
    const key = calendarKey(c.date);
    calendarInicioMap.set(key, c.dayNumber);
    const finNum = c.dayNumberFin ?? c.dayNumber;
    calendarFinMap.set(key, finNum);
    finNumberToDate.set(finNum, key);
  });

  for (let i = 0; i < input.data.length; i++) {
    const row = input.data[i];
    try {
      const getVal = (name: string) => {
        const key = Object.keys(row).find((k) => k.trim().toLowerCase() === name.toLowerCase());
        return key ? row[key] : undefined;
      };

      const code = (getVal("Orden Trabajo") || getVal("Orden de trabajo") || getVal("Orden"))?.toString().trim();
      const estadoSecundario = (getVal("Estado secundario") || getVal("Estado secundarios"))
        ?.toString()
        .trim()
        .toUpperCase();

      if (!code) continue;

      const orderNum = parseInt(code.replace(/\D/g, ""));
      if (isNaN(orderNum) || orderNum <= 3000000) continue;

      // Liberación: si el archivo trae la columna de estado secundario y esta orden viene vacía,
      // una orden DEVUELTA vuelve a EN_EJECUCION. Es la única forma de sacarla de DEVUELTA.
      if (fileHasEstadoCol && !estadoSecundario) {
        const devuelta = await prisma.workOrder.findUnique({
          where: { code },
          select: { id: true, status: true }
        });
        if (devuelta && devuelta.status === "DEVUELTA") {
          await prisma.workOrder.update({ select: { id: true },
            where: { id: devuelta.id },
            data: { status: "EN_EJECUCION", estadoSecundario: null, lastStatusChangeAt: new Date() }
          });
          await prisma.workOrderHistory.create({ select: { id: true },
            data: {
              workOrderId: devuelta.id,
              fromStatus: "DEVUELTA",
              toStatus: "EN_EJECUCION",
              note: "Orden liberada de DEVUELTA: el cargue de devoluciones la trae sin estado secundario",
              changedById: input.userId
            }
          });
          liberadasCount++;
        }
      }

      // Regla de devoluciones: la fila solo se procesa si la orden existe, tiene fecha de
      // asignación y la Fecha Devolución es igual o posterior (mismo día vale) a la asignación.
      // Si no se cumple, se omite por completo: no cambia estado, no guarda historial
      // y no calcula días de descuento.
      const ordenPrevia = await prisma.workOrder.findUnique({
        where: { code },
        select: { assignedAt: true }
      });
      if (!ordenPrevia || !ordenPrevia.assignedAt) {
        ignoredCount++;
        continue;
      }
      const fechaDevPrevia = pickBestDateByMap(
        getVal("Fecha Devolución") || getVal("Fecha Devolucion"),
        calendarInicioMap
      );
      if (!fechaDevPrevia || bogotaDateKey(fechaDevPrevia) < bogotaDateKey(ordenPrevia.assignedAt)) {
        ignoredCount++;
        continue;
      }

      if (estadoSecundario === "DEVUELTA") {
        // Regla: una orden CERRADA, GESTIONADA o FACTURADA no puede quedar en estado DEVUELTA.
        const finalStatuses: WorkOrderStatus[] = ["CERRADA", "GESTIONADA", "FACTURADA"];
        const existingOrder = await prisma.workOrder.findUnique({
          where: { code },
          select: { id: true, status: true }
        });
        if (existingOrder && finalStatuses.includes(existingOrder.status)) {
          writeLog(`INFO: Orden ${code} no se marca DEVUELTA porque está en estado ${existingOrder.status}`);
          ignoredCount++;
        } else if (
          existingOrder &&
          (existingOrder.status === "ON_HOLD" ||
            (await prisma.novedad.count({ where: { workOrderId: existingOrder.id, fechaFin: null } })) > 0)
        ) {
          writeLog(`INFO: Orden ${code} no se marca DEVUELTA porque tiene una pausa/novedad registrada en el sistema`);
          ignoredCount++;
        } else {
          const now = new Date();
          const order = await prisma.workOrder.upsert({
            where: { code },
            update: {
              status: "DEVUELTA",
              estadoSecundario: "DEVUELTA",
              updatedAt: now
            },
            create: {
              code,
              title: `Orden ${code}`,
              description: "",
              status: "DEVUELTA",
              estadoSecundario: "DEVUELTA",
              createdById: input.userId,
              lastStatusChangeAt: now
            }
          });

          const lastHistory = await prisma.workOrderHistory.findFirst({
            where: { workOrderId: order.id },
            orderBy: { changedAt: "desc" }
          });

          if (!lastHistory || lastHistory.toStatus !== "DEVUELTA") {
            await prisma.workOrderHistory.create({ select: { id: true },
              data: {
                workOrderId: order.id,
                fromStatus: existingOrder?.status,
                toStatus: "DEVUELTA",
                note: "Orden marcada como DEVUELTA desde el cargue de devoluciones",
                changedById: input.userId
              }
            });
          }
          deletedCount++;
        }
      }

      const fechaDevolucionVal = getVal("Fecha Devolución") || getVal("Fecha Devolucion");
      const fechaRespuestaVal = getVal("Fecha Respuesta");

      if (!(fechaDevolucionVal && fechaRespuestaVal)) {
        if (debugSample.length < 50) {
          debugSample.push({
            fila: i + 1,
            orden: code,
            motivo: "Falta fecha devolucion o fecha respuesta",
            fechaDevolucion: asRawStr(fechaDevolucionVal),
            fechaRespuesta: asRawStr(fechaRespuestaVal),
            devKey: "",
            resKey: "",
            devEnCalendar: false,
            resEnCalendar: false
          });
        }
        ignoredCount++;
        continue;
      }

      const dDev = pickBestDateByMap(fechaDevolucionVal, calendarInicioMap);
      const dRes = pickBestDateByMap(fechaRespuestaVal, calendarFinMap);
      if (!(dDev && dRes)) {
        if (debugSample.length < 50) {
          debugSample.push({
            fila: i + 1,
            orden: code,
            motivo: "No se pudo parsear fecha devolucion o respuesta",
            fechaDevolucion: asRawStr(fechaDevolucionVal),
            fechaRespuesta: asRawStr(fechaRespuestaVal),
            devKey: dDev ? bogotaDateKey(dDev) : "",
            resKey: dRes ? bogotaDateKey(dRes) : "",
            devEnCalendar: dDev ? calendarInicioMap.has(bogotaDateKey(dDev)) : false,
            resEnCalendar: dRes ? calendarFinMap.has(bogotaDateKey(dRes)) : false
          });
        }
        ignoredCount++;
        continue;
      }

      const devKey = bogotaDateKey(dDev);
      const resKey = bogotaDateKey(dRes);
      const inicioDev = calendarInicioMap.get(devKey);
      let finRes = calendarFinMap.get(resKey);

      const isAfter1700 = bogotaMinutes(dRes) > 17 * 60;

      let fechaFinEfectiva = new Date(dRes);
      if (finRes !== undefined && isAfter1700) {
        finRes = finRes + 1;
        const effectiveKey = finNumberToDate.get(finRes);
        if (effectiveKey) {
          const [y, m, d] = effectiveKey.split("-").map((v) => parseInt(v, 10));
          const minutes = bogotaMinutes(dRes);
          const hh = Math.floor(minutes / 60);
          const mm = minutes % 60;
          fechaFinEfectiva = makeBogotaDate(y, m, d, hh, mm, 0);
        }
      }
      const fechaFinEfectivaIso = fechaFinEfectiva.toISOString();

      if (inicioDev === undefined || finRes === undefined) {
        if (debugSample.length < 50) {
          debugSample.push({
            fila: i + 1,
            orden: code,
            motivo: "Fecha no encontrada en Calendar (inicio o fin)",
            fechaDevolucion: asRawStr(fechaDevolucionVal),
            fechaRespuesta: asRawStr(fechaRespuestaVal),
            devKey,
            resKey,
            devEnCalendar: calendarInicioMap.has(devKey),
            resEnCalendar: calendarFinMap.has(resKey)
          });
        }
        ignoredCount++;
        continue;
      }

      const order = await prisma.workOrder.findUnique({ where: { code } });
      if (!order) {
        ignoredCount++;
        continue;
      }

      // La validación de fecha de asignación ya se hizo al inicio de la fila (se repite por seguridad).
      const dAsig = order.assignedAt;
      if (dAsig && bogotaDateKey(dDev) < bogotaDateKey(dAsig)) {
        ignoredCount++;
        continue;
      }

      const diff = finRes - inicioDev;
      if (diff <= 0) {
        ignoredCount++;
        continue;
      }

      const finDayPrefix = fechaFinEfectivaIso.slice(0, 10);
      const existingDiscount = await prisma.workOrderHistory.findFirst({
        where: {
          workOrderId: order.id,
          note: { contains: "Descuento por devolución" },
          fechaInicio: dDev.toISOString(),
          fechaFin: { startsWith: finDayPrefix }
        }
      });

      const note = `Descuento por devolución: ${diff} días${isAfter1700 ? " (+1 por respuesta > 17:00)" : ""} (Fecha Devolución: ${dDev.toLocaleString()} - Fecha Respuesta: ${dRes.toLocaleString()})`;

      if (existingDiscount) {
        if (existingDiscount.fechaFin !== fechaFinEfectivaIso || existingDiscount.note !== note) {
          await prisma.workOrderHistory.update({ select: { id: true },
            where: { id: existingDiscount.id },
            data: { fechaFin: fechaFinEfectivaIso, note }
          });
        }
        ignoredCount++;
        continue;
      }

      await prisma.workOrder.update({ select: { id: true },
        where: { id: order.id },
        data: { diasDescuento: { increment: diff } }
      });

      await prisma.workOrderHistory.create({ select: { id: true },
        data: {
          workOrderId: order.id,
          toStatus: order.status,
          fechaInicio: dDev.toISOString(),
          fechaFin: fechaFinEfectivaIso,
          note,
          changedById: input.userId
        }
      });

      updatedCount++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i + 1}: ${msg}`);
    }

    if ((i + 1) % 2000 === 0 && input.onProgress) {
      await input.onProgress({ rows: i + 1, success: updatedCount, errors: rowErrors.length });
    }
  }

  if (input.onProgress) {
    await input.onProgress({ rows: input.data.length, success: updatedCount, errors: rowErrors.length });
  }

  return {
    message: `Proceso de Devoluciones finalizado. ${deletedCount} eliminadas, ${updatedCount} actualizadas, ${liberadasCount} liberadas.`,
    count: updatedCount,
    deleted: deletedCount,
    ignored: ignoredCount,
    errors: rowErrors.length,
    errorDetails: rowErrors,
    debugSample
  };
}

async function processCalendarioJob(input: {
  data: Record<string, unknown>[];
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let successCount = 0;
  let errorCount = 0;
  const rowErrors: string[] = [];
  const debugSample: Array<{ fila: number; fecha: string; inicio: number; fin: number | null }> = [];
  const duplicateSample: Array<{ fecha: string; prevFila: number; fila: number; prevInicio: number; prevFin: number | null; inicio: number; fin: number | null }> = [];
  const seenByDate = new Map<string, { fila: number; inicio: number; fin: number | null }>();

  await prisma.calendar.deleteMany({});

  for (let i = 0; i < input.data.length; i++) {
    const row = input.data[i];
    try {
      const fechaVal =
        getRowVal(row, "fecha") ??
        getRowVal(row, "Fecha") ??
        (() => {
          const v = Object.values(row).find((x) => {
            const s = String(x ?? "").trim();
            if (!s) return false;
            return /^(\d{4})-(\d{2})-(\d{2})/.test(s) || /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.test(s);
          });
          return v;
        })();

      let inicioVal = getRowVal(row, "Incio") ?? getRowVal(row, "Inicio");
      let finVal = getRowVal(row, "Fin");
      if (inicioVal === undefined && finVal === undefined) {
        const picked = pickCalendarNumbersFromRow(row);
        inicioVal = picked.inicio ?? undefined;
        finVal = picked.fin ?? undefined;
      }

      const hasInicio = !(inicioVal === undefined || inicioVal === null || inicioVal === "");
      const hasFin = !(finVal === undefined || finVal === null || finVal === "");
      if (!fechaVal || (!hasInicio && !hasFin)) continue;

      let date: Date | null = null;
      if (fechaVal instanceof Date) {
        const key = bogotaDateKey(fechaVal);
        const [y, m, d] = key.split("-").map((v) => parseInt(v, 10));
        date = makeBogotaDate(y, m, d, 0, 0, 0);
      } else {
        const candidates = parseFlexibleDateCandidates(fechaVal);
        const picked = candidates[0] ?? null;
        if (picked) {
          const key = bogotaDateKey(picked);
          const [y, m, d] = key.split("-").map((v) => parseInt(v, 10));
          date = makeBogotaDate(y, m, d, 0, 0, 0);
        }
      }

      if (!date || isNaN(date.getTime())) {
        rowErrors.push(`Fila ${i + 1}: Fecha inválida ${fechaVal}`);
        errorCount++;
        continue;
      }

      const normalizedKey = bogotaDateKey(date);
      const [ny, nm, nd] = normalizedKey.split("-").map((v) => parseInt(v, 10));
      const normalizedDate = makeBogotaDate(ny, nm, nd, 0, 0, 0);

      const parsedInicio = hasInicio ? parseIntLoose(inicioVal) : NaN;
      const parsedFin = hasFin ? parseIntLoose(finVal) : NaN;
      const dayNumber = Number.isFinite(parsedInicio) ? parsedInicio : parsedFin;
      const dayNumberFin = Number.isFinite(parsedFin) ? parsedFin : null;
      if (isNaN(dayNumber)) {
        rowErrors.push(`Fila ${i + 1}: Inicio/Fin no es número (Inicio=${inicioVal ?? ""}, Fin=${finVal ?? ""})`);
        errorCount++;
        continue;
      }

      const prev = seenByDate.get(normalizedKey);
      if (prev && duplicateSample.length < 20) {
        duplicateSample.push({
          fecha: normalizedKey,
          prevFila: prev.fila,
          fila: i + 1,
          prevInicio: prev.inicio,
          prevFin: prev.fin,
          inicio: dayNumber,
          fin: dayNumberFin
        });
      }
      if (!prev) {
        seenByDate.set(normalizedKey, { fila: i + 1, inicio: dayNumber, fin: dayNumberFin });
      }

      await prisma.calendar.upsert({ select: { id: true },
        where: { date: normalizedDate },
        update: { dayNumber, dayNumberFin },
        create: { date: normalizedDate, dayNumber, dayNumberFin }
      });
      successCount++;
      if (debugSample.length < 20) debugSample.push({ fila: i + 1, fecha: normalizedKey, inicio: dayNumber, fin: dayNumberFin });
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i + 1}: ${msg}`);
    }

    if ((i + 1) % 2000 === 0 && input.onProgress) {
      await input.onProgress({ rows: i + 1, success: successCount, errors: errorCount });
    }
  }

  if (input.onProgress) {
    await input.onProgress({ rows: input.data.length, success: successCount, errors: errorCount });
  }

  return {
    message: `Calendario actualizado: ${successCount} registros.`,
    count: successCount,
    errors: errorCount,
    errorDetails: rowErrors,
    debugSample,
    duplicateSample
  };
}

async function processActividadesBaremoJob(input: {
  data: Record<string, unknown>[];
  userId: string;
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let successCount = 0;
  let errorCount = 0;
  const rowErrors: string[] = [];

  const normalizeHeader = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ");

  const getVal = (row: Record<string, unknown>, name: string) => {
    const target = normalizeHeader(name);
    const key = Object.keys(row).find((k) => normalizeHeader(k) === target);
    return key ? row[key] : undefined;
  };

  const parseNumber = (val: unknown) => {
    if (val === null || val === undefined) return null;
    if (typeof val === "number") return Number.isFinite(val) ? val : null;
    const str = String(val).trim();
    if (!str) return null;
    const normalized = str.replace(/\./g, "").replace(",", ".").replace(/[^\d.-]/g, "");
    const n = parseFloat(normalized);
    return Number.isFinite(n) ? n : null;
  };

  const parseDate = (val: unknown) => {
    return parseFlexibleDateCandidates(val)[0] ?? null;
  };

  const stableStringify = (obj: Record<string, unknown>) => {
    const keys = Object.keys(obj).sort();
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = obj[k];
    return JSON.stringify(out);
  };

  const allowedBars = new Set([
    1, 2, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 25, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39,
    40, 41, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79,
    80, 81, 82, 83, 84, 86, 87, 88, 89, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112,
    113
  ]);

  const chunk = <T,>(arr: T[], size: number) => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const withRetry = async <T,>(fn: () => Promise<T>) => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fn();
      } catch (e) {
        lastErr = e;
        const msg = e instanceof Error ? e.message : String(e);
        const retryable =
          msg.toLowerCase().includes("database is locked") ||
          msg.toLowerCase().includes("socket timeout") ||
          msg.toLowerCase().includes("busy") ||
          msg.toLowerCase().includes("too many sql variables");
        if (!retryable || attempt === 2) throw e;
        await sleep(400 * Math.pow(2, attempt));
      }
    }
    throw lastErr;
  };

  try {
    await prisma.$executeRawUnsafe("PRAGMA busy_timeout = 60000");
  } catch (err) {
    const msg = err instanceof Error ? err.message : "UNKNOWN";
    writeLog(`WARN: No se pudo configurar busy_timeout: ${msg}`);
  }

  const latestByCodigo = new Map<
    string,
    {
      codigo: string;
      estado: string | null;
      tipo: string | null;
      origen: string | null;
      fechaSolicitud: Date | null;
      fechaAsignacion: Date | null;
      fechaGestion: Date | null;
      gestor: string | null;
      nivelTension: string | null;
      proyecto: string | null;
      actaFacturacion: string | null;
      nombreIncremento: string | null;
      estadoIncremento: string | null;
      total: number | null;
      totalConIva: number | null;
      totalBarSum: number;
      baremo: Record<string, number>;
    }
  >();

  for (let i = 0; i < input.data.length; i++) {
    const row = input.data[i];
    try {
      const codigo = (getVal(row, "Código") ?? getVal(row, "Codigo") ?? getVal(row, "CÃ³digo"))?.toString().trim();
      if (!codigo) {
        errorCount++;
        rowErrors.push(`Fila ${i + 1}: Falta Código`);
        continue;
      }

      const orderNum = parseInt(codigo.replace(/\D/g, ""));
      if (isNaN(orderNum) || orderNum <= 3000000) continue;

      const estado = (getVal(row, "Estado") ?? "").toString().trim() || null;
      const tipo = (getVal(row, "Tipo") ?? "").toString().trim() || null;
      const origen = (getVal(row, "Origen") ?? "").toString().trim() || null;

      const fechaSolicitud = parseDate(getVal(row, "Fecha solicitud"));
      const fechaAsignacion =
        parseDate(getVal(row, "Fecha asignación")) ??
        parseDate(getVal(row, "Fecha asignacion")) ??
        parseDate(getVal(row, "Fecha asignaciÃ³n"));
      const fechaGestion =
        parseDate(getVal(row, "Fecha gestión")) ??
        parseDate(getVal(row, "Fecha gestion")) ??
        parseDate(getVal(row, "Fecha gestiÃ³n"));

      const gestor = (getVal(row, "Gestor") ?? "").toString().trim() || null;
      const nivelTension =
        (getVal(row, "Nivel de tensión") ?? getVal(row, "Nivel de tension") ?? getVal(row, "Nivel de tensiÃ³n") ?? "")?.toString().trim() || null;
      const proyecto = (getVal(row, "Proyecto") ?? "").toString().trim() || null;
      const actaFacturacion =
        (getVal(row, "Acta facturación") ?? getVal(row, "Acta facturacion") ?? getVal(row, "Acta facturaciÃ³n") ?? "")?.toString().trim() || null;
      const nombreIncremento = (getVal(row, "Nombre incremento") ?? "").toString().trim() || null;
      const estadoIncremento = (getVal(row, "Estado incremento") ?? "").toString().trim() || null;
      const total = parseNumber(getVal(row, "Total"));
      const totalConIva = parseNumber(getVal(row, "Total con IVA")) ?? parseNumber(getVal(row, "Total con Iva")) ?? parseNumber(getVal(row, "Total con IVA "));

      const baremo: Record<string, number> = {};
      let totalBarSum = 0;
      for (const key of Object.keys(row)) {
        const k = normalizeHeader(key);
        const m = /^bar_(\d+)$/.exec(k);
        if (!m) continue;
        const value = parseNumber(row[key]);
        if (value === null) continue;
        const idx = parseInt(m[1], 10);
        if (allowedBars.has(idx)) totalBarSum += value;
        baremo[`bar_${idx}`] = value;
      }

      latestByCodigo.set(codigo, {
        codigo,
        estado,
        tipo,
        origen,
        fechaSolicitud,
        fechaAsignacion,
        fechaGestion,
        gestor,
        nivelTension,
        proyecto,
        actaFacturacion,
        nombreIncremento,
        estadoIncremento,
        total,
        totalConIva,
        totalBarSum,
        baremo
      });
      successCount++;
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Fila ${i + 1}: ${msg}`);
    }

    if ((i + 1) % 2000 === 0 && input.onProgress) {
      await input.onProgress({ rows: i + 1, success: successCount, errors: errorCount });
    }
  }

  const codigos = [...latestByCodigo.keys()];
  const existingMap = new Map<string, Prisma.ActividadBaremoGetPayload<{ select: {
    codigo: true;
    estado: true;
    tipo: true;
    origen: true;
    fechaSolicitud: true;
    fechaAsignacion: true;
    fechaGestion: true;
    gestor: true;
    nivelTension: true;
    proyecto: true;
    actaFacturacion: true;
    nombreIncremento: true;
    estadoIncremento: true;
    total: true;
    totalConIva: true;
    totalBarSum: true;
    ansRef: true;
    ansCalc: true;
    baremo: true;
  } }>>();

  for (const group of chunk(codigos, 900)) {
    const found = await prisma.actividadBaremo.findMany({
      where: { codigo: { in: group } },
      select: {
        codigo: true,
        estado: true,
        tipo: true,
        origen: true,
        fechaSolicitud: true,
        fechaAsignacion: true,
        fechaGestion: true,
        gestor: true,
        nivelTension: true,
        proyecto: true,
        actaFacturacion: true,
        nombreIncremento: true,
        estadoIncremento: true,
        total: true,
        totalConIva: true,
        totalBarSum: true,
        ansRef: true,
        ansCalc: true,
        baremo: true
      }
    });
    for (const r of found) existingMap.set(r.codigo, r);
  }

  const ansMap = new Map<string, number>();
  for (const group of chunk(codigos, 900)) {
    const found = await prisma.workOrder.findMany({
      where: { code: { in: group } },
      select: { code: true, ansOportunidad: true }
    });
    for (const r of found) {
      if (r.ansOportunidad != null) ansMap.set(r.code, r.ansOportunidad);
    }
  }

  let createdCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;

  const creates: Array<Prisma.ActividadBaremoCreateManyInput> = [];
  const updates: Array<{ codigo: string; data: Prisma.ActividadBaremoUpdateInput }> = [];
  const historyRows: Array<Prisma.WorkOrderHistoryCreateManyInput> = [];

  for (const [codigo, row] of latestByCodigo.entries()) {
    const ansRef = ansMap.get(codigo) ?? null;
    const rawAnsCalc = ansRef != null ? (row.totalBarSum < 23 ? 0 : (row.totalBarSum / 23) * ansRef - ansRef) : null;
    const ansCalc = rawAnsCalc == null ? null : Math.floor(rawAnsCalc);

    const newData = {
      codigo,
      estado: row.estado,
      tipo: row.tipo,
      origen: row.origen,
      fechaSolicitud: row.fechaSolicitud,
      fechaAsignacion: row.fechaAsignacion,
      fechaGestion: row.fechaGestion,
      gestor: row.gestor,
      nivelTension: row.nivelTension,
      proyecto: row.proyecto,
      actaFacturacion: row.actaFacturacion,
      nombreIncremento: row.nombreIncremento,
      estadoIncremento: row.estadoIncremento,
      total: row.total,
      totalConIva: row.totalConIva,
      totalBarSum: row.totalBarSum,
      ansRef,
      ansCalc,
      baremo: row.baremo
    };

    const existing = existingMap.get(codigo);
    if (!existing) {
      creates.push(newData);
      createdCount++;
      continue;
    }

    const beforeScalars = {
      estado: existing.estado,
      tipo: existing.tipo,
      origen: existing.origen,
      fechaSolicitud: existing.fechaSolicitud ? existing.fechaSolicitud.toISOString() : null,
      fechaAsignacion: existing.fechaAsignacion ? existing.fechaAsignacion.toISOString() : null,
      fechaGestion: existing.fechaGestion ? existing.fechaGestion.toISOString() : null,
      gestor: existing.gestor,
      nivelTension: existing.nivelTension,
      proyecto: existing.proyecto,
      actaFacturacion: existing.actaFacturacion,
      nombreIncremento: existing.nombreIncremento,
      estadoIncremento: existing.estadoIncremento,
      total: existing.total,
      totalConIva: existing.totalConIva,
      totalBarSum: existing.totalBarSum,
      ansRef: existing.ansRef,
      ansCalc: existing.ansCalc
    };
    const newScalars = {
      estado: newData.estado,
      tipo: newData.tipo,
      origen: newData.origen,
      fechaSolicitud: newData.fechaSolicitud ? newData.fechaSolicitud.toISOString() : null,
      fechaAsignacion: newData.fechaAsignacion ? newData.fechaAsignacion.toISOString() : null,
      fechaGestion: newData.fechaGestion ? newData.fechaGestion.toISOString() : null,
      gestor: newData.gestor,
      nivelTension: newData.nivelTension,
      proyecto: newData.proyecto,
      actaFacturacion: newData.actaFacturacion,
      nombreIncremento: newData.nombreIncremento,
      estadoIncremento: newData.estadoIncremento,
      total: newData.total,
      totalConIva: newData.totalConIva,
      totalBarSum: newData.totalBarSum,
      ansRef: newData.ansRef,
      ansCalc: newData.ansCalc
    };

    const sameScalars = JSON.stringify(beforeScalars) === JSON.stringify(newScalars);
    const sameBaremo =
      stableStringify((existing.baremo as Record<string, unknown>) || {}) ===
      stableStringify(newData.baremo as unknown as Record<string, unknown>);

    if (sameScalars && sameBaremo) {
      unchangedCount++;
      continue;
    }

    updates.push({ codigo, data: newData });
    updatedCount++;
  }

  const workOrderMap = new Map<string, { id: string; status: WorkOrderStatus }>();
  for (const group of chunk(codigos, 900)) {
    const found = await prisma.workOrder.findMany({
      where: { code: { in: group } },
      select: { id: true, code: true, status: true }
    });
    for (const r of found) workOrderMap.set(r.code, { id: r.id, status: r.status });
  }

  for (const group of chunk(creates, 30)) {
    if (group.length === 0) continue;
    await withRetry(() => prisma.actividadBaremo.createMany({ data: group }));
  }

  for (const group of chunk(updates, 20)) {
    const ops = group.map((u) => prisma.actividadBaremo.update({ where: { codigo: u.codigo }, data: u.data }));
    if (ops.length === 0) continue;
    await withRetry(() => prisma.$transaction(ops));
  }

  for (const [codigo, row] of latestByCodigo.entries()) {
    const existing = existingMap.get(codigo);
    const ansRef = ansMap.get(codigo) ?? null;
    const rawAnsCalc = ansRef != null ? (row.totalBarSum < 23 ? 0 : (row.totalBarSum / 23) * ansRef - ansRef) : null;
    const ansCalc = rawAnsCalc == null ? null : Math.floor(rawAnsCalc);

    const order = workOrderMap.get(codigo);
    if (!order) continue;

    if (!existing) {
      historyRows.push({
        workOrderId: order.id,
        toStatus: order.status,
        note: `Carga Actividades Baremo`,
        noteDetail: `TotalBaremo=${row.totalBarSum}; ANS=${ansRef ?? ""}; Resultado=${ansCalc ?? ""}`,
        changedById: input.userId
      });
      continue;
    }

    const beforeScalars = {
      estado: existing.estado,
      tipo: existing.tipo,
      origen: existing.origen,
      fechaSolicitud: existing.fechaSolicitud ? existing.fechaSolicitud.toISOString() : null,
      fechaAsignacion: existing.fechaAsignacion ? existing.fechaAsignacion.toISOString() : null,
      fechaGestion: existing.fechaGestion ? existing.fechaGestion.toISOString() : null,
      gestor: existing.gestor,
      nivelTension: existing.nivelTension,
      proyecto: existing.proyecto,
      actaFacturacion: existing.actaFacturacion,
      nombreIncremento: existing.nombreIncremento,
      estadoIncremento: existing.estadoIncremento,
      total: existing.total,
      totalConIva: existing.totalConIva,
      totalBarSum: existing.totalBarSum,
      ansRef: existing.ansRef,
      ansCalc: existing.ansCalc
    };
    const newScalars = {
      estado: row.estado,
      tipo: row.tipo,
      origen: row.origen,
      fechaSolicitud: row.fechaSolicitud ? row.fechaSolicitud.toISOString() : null,
      fechaAsignacion: row.fechaAsignacion ? row.fechaAsignacion.toISOString() : null,
      fechaGestion: row.fechaGestion ? row.fechaGestion.toISOString() : null,
      gestor: row.gestor,
      nivelTension: row.nivelTension,
      proyecto: row.proyecto,
      actaFacturacion: row.actaFacturacion,
      nombreIncremento: row.nombreIncremento,
      estadoIncremento: row.estadoIncremento,
      total: row.total,
      totalConIva: row.totalConIva,
      totalBarSum: row.totalBarSum,
      ansRef,
      ansCalc
    };
    const sameScalars = JSON.stringify(beforeScalars) === JSON.stringify(newScalars);
    const sameBaremo =
      stableStringify((existing.baremo as Record<string, unknown>) || {}) ===
      stableStringify(row.baremo as unknown as Record<string, unknown>);

    if (sameScalars && sameBaremo) continue;

    historyRows.push({
      workOrderId: order.id,
      toStatus: order.status,
      note: `Actualización Actividades Baremo`,
      noteDetail: `Antes: TotalBaremo=${existing.totalBarSum ?? ""}; Resultado=${existing.ansCalc ?? ""} | Después: TotalBaremo=${row.totalBarSum}; Resultado=${ansCalc ?? ""}`,
      changedById: input.userId
    });
  }

  for (const group of chunk(historyRows, 100)) {
    if (group.length === 0) continue;
    await withRetry(() => prisma.workOrderHistory.createMany({ data: group }));
  }

  if (input.onProgress) {
    await input.onProgress({ rows: input.data.length, success: successCount, errors: errorCount });
  }

  return {
    message: `Actividades Baremo: ${createdCount} creadas, ${updatedCount} actualizadas, ${unchangedCount} sin cambios.`,
    count: successCount,
    updated: updatedCount,
    created: createdCount,
    unchanged: unchangedCount,
    errors: errorCount,
    errorDetails: rowErrors
  };
}

async function processRecorridoIncrementosJob(input: {
  data: Record<string, unknown>[];
  userId: string;
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let successCount = 0;
  let errorCount = 0;
  const rowErrors: string[] = [];
  const debugSample: Array<{
    fila: number;
    orden: string;
    nombreIncremento: string;
    motivo: string;
    fechaInicioRaw: string;
    fechaFinRaw: string;
    inicioKey: string;
    finKey: string;
    inicioEnCalendar: boolean;
    finEnCalendar: boolean;
  }> = [];

  const asRawStr = (v: unknown) => {
    if (v instanceof Date) return v.toISOString();
    return String(v ?? "");
  };

  const normalizeHeader = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ");

  const getVal = (row: Record<string, unknown>, name: string) => {
    const target = normalizeHeader(name);
    const key = Object.keys(row).find((k) => normalizeHeader(k) === target);
    return key ? row[key] : undefined;
  };

  const parseDate = (val: unknown) => {
    return parseDateCandidatesWithSwap(val)[0] ?? null;
  };

  const parseIntSafe = (val: unknown) => {
    if (val === null || val === undefined) return null;
    if (typeof val === "number") return Number.isFinite(val) ? Math.trunc(val) : null;
    const str = String(val).trim();
    if (!str) return null;
    const normalized = str.replace(/[^\d-]/g, "");
    const n = parseInt(normalized, 10);
    return Number.isFinite(n) ? n : null;
  };

  const parseBool = (val: unknown) => {
    if (val === null || val === undefined) return null;
    if (typeof val === "boolean") return val;
    const s = String(val).trim().toLowerCase();
    if (!s) return null;
    if (["1", "true", "si", "sí", "s", "y", "yes"].includes(s)) return true;
    if (["0", "false", "no", "n"].includes(s)) return false;
    return null;
  };

  const stableStringify = (obj: Record<string, unknown>) => {
    const keys = Object.keys(obj).sort();
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = obj[k];
    return JSON.stringify(out);
  };

  const chunk = <T,>(arr: T[], size: number) => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const withRetry = async <T,>(fn: () => Promise<T>) => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fn();
      } catch (e) {
        lastErr = e;
        const msg = e instanceof Error ? e.message : String(e);
        const retryable =
          msg.toLowerCase().includes("database is locked") ||
          msg.toLowerCase().includes("socket timeout") ||
          msg.toLowerCase().includes("busy") ||
          msg.toLowerCase().includes("too many sql variables");
        if (!retryable || attempt === 2) throw e;
        await sleep(400 * Math.pow(2, attempt));
      }
    }
    throw lastErr;
  };

  try {
    await prisma.$executeRawUnsafe("PRAGMA busy_timeout = 60000");
  } catch (err) {
    const msg = err instanceof Error ? err.message : "UNKNOWN";
    writeLog(`WARN: No se pudo configurar busy_timeout: ${msg}`);
  }

  const calendarRows = await getCalendarRows();
  const calendarInicioMap = new Map<string, number>();
  const calendarFinMap = new Map<string, number>();
  for (const r of calendarRows) {
    const key = calendarKey(r.date);
    calendarInicioMap.set(key, r.dayNumber);
    calendarFinMap.set(key, r.dayNumberFin ?? r.dayNumber);
  }

  const normalizeTransition = (value: string) =>
    value
      .trim()
      .toUpperCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ");

  const responsableMap: Record<string, string> = {
    "DE IGD A INL": "OCA",
    "DE INL A IGD": "OCA",
    "DE INL A PME": "OCA",
    IGD: "OCA",
    DEL: "OCA/ENEL",
    INL: "OCA/ENEL",
    PME: "ENEL",
    "DE ERR A ESE": "ENEL",
    "DE IGD A DEL": "ENEL",
    "DE IGD A ERR": "ENEL",
    "DE IGD A ESE": "ENEL",
    "DE IGD A NOI": "ENEL",
    "DE IGD A PME": "ENEL",
    "DE INL A DEL": "ENEL",
    "DE INL A ERR": "ENEL",
    "DE INL A ESE": "ENEL",
    "DE INL A NOI": "ENEL",
    "DE PME A DEL": "ENEL",
    "DE PME A ERR": "ENEL",
    "DE PME A ESE": "ENEL",
    "DE PME A IGD": "ENEL",
    "DE PME A INL": "ENEL",
    ESE: "ENEL",
    NOI: "ENEL",
    "DE DEL A NOI": "NA",
    "DE ESE A NOI": "NA",
    "DE ESE A PME": "ENEL",
    "0": "NA"
  };

  const computeDias = (inicio: Date, fin: Date) => {
    const iKey = bogotaDateKey(inicio);
    const fKey = bogotaDateKey(fin);
    const iNum = calendarInicioMap.get(iKey);
    const fNum = calendarFinMap.get(fKey);
    if (iNum === undefined || fNum === undefined) return null;
    const cutoffMinutes = 17 * 60;
    const finMinutes = bogotaMinutes(fin);
    const extraDay = finMinutes > cutoffMinutes ? 1 : 0;
    const sameDay = iKey === fKey;
    const base = sameDay && finMinutes < cutoffMinutes ? 0 : Math.max(0, fNum - iNum + extraDay);
    return Math.max(0, base);
  };

  const latestByKey = new Map<
    string,
    {
      orderCode: string;
      tipo: string | null;
      origen: string | null;
      estOrigenEstLlegada: string | null;
      responsable: string | null;
      nombreIncremento: string;
      csStatus: string | null;
      fechaSolicitud: Date | null;
      fechaAsignacion: Date | null;
      fechaGestion: Date | null;
      estadoAnterior: string | null;
      estadoActual: string | null;
      fechaInicio: Date;
      fechaFin: Date | null;
      cantidadIncrementos: number | null;
      flagFechaFin: boolean | null;
      diasEnel: number | null;
    }
  >();

  for (let i = 0; i < input.data.length; i++) {
    const row = input.data[i];
    try {
      const orderCode = (getVal(row, "Orden de Trabajo") ?? getVal(row, "Orden") ?? getVal(row, "Orden de trabajo"))?.toString().trim();
      const nombreIncremento = (getVal(row, "Nombre Incremento") ?? getVal(row, "Nombre incremento"))?.toString().trim();
      const { inicio: fechaInicio, fin: fechaFin } = pickBestDatePairByCalendar(
        getVal(row, "FECHA_INICIO"),
        getVal(row, "FECHA_FIN"),
        calendarInicioMap,
        calendarFinMap
      );

      if (!orderCode) {
        errorCount++;
        rowErrors.push(`Fila ${i + 1}: Falta Orden de Trabajo`);
        continue;
      }
      const orderNum = parseInt(orderCode.replace(/\D/g, ""));
      if (isNaN(orderNum) || orderNum <= 3000000) continue;

      if (!nombreIncremento) {
        errorCount++;
        rowErrors.push(`Fila ${i + 1}: Falta Nombre Incremento (${orderCode})`);
        continue;
      }
      if (!fechaInicio) {
        errorCount++;
        rowErrors.push(`Fila ${i + 1}: Falta FECHA_INICIO (${orderCode})`);
        continue;
      }

      const tipo = (getVal(row, "Tipo") ?? "").toString().trim() || null;
      const origen = (getVal(row, "Origen") ?? "").toString().trim() || null;
      const csStatus = (getVal(row, "CS_STATUS") ?? "").toString().trim() || null;
      const fechaSolicitud = parseDate(getVal(row, "Fecha solicitud"));
      const fechaAsignacion =
        parseDate(getVal(row, "Fecha asignación")) ??
        parseDate(getVal(row, "Fecha asignacion")) ??
        parseDate(getVal(row, "Fecha asignaciÃ³n"));
      const fechaGestion =
        parseDate(getVal(row, "Fecha gestión")) ??
        parseDate(getVal(row, "Fecha gestion")) ??
        parseDate(getVal(row, "Fecha gestiÃ³n"));
      const estadoAnterior = (getVal(row, "ESTADO_ANTERIOR") ?? "").toString().trim() || null;
      const estadoActual = (getVal(row, "ESTADO_ACTUAL") ?? "").toString().trim() || null;
      const cantidadIncrementos = parseIntSafe(getVal(row, "Cantidad Incrementos"));
      const flagFechaFin = parseBool(getVal(row, "FLAG_FECHA_FIN"));

      const rawTrans = (getVal(row, "Est_origen_Est_llegada") ?? getVal(row, "Est_origen_Est_llegada ") ?? "").toString().trim();
      const derivedTrans = rawTrans || (estadoAnterior && estadoActual ? `de ${estadoAnterior} a ${estadoActual}` : estadoActual || estadoAnterior || "0");
      const estOrigenEstLlegada = derivedTrans ? normalizeTransition(derivedTrans) : null;
      const responsable = estOrigenEstLlegada ? responsableMap[estOrigenEstLlegada] ?? "NA" : null;
      const computedDiasEnel = responsable === "ENEL" && fechaFin ? computeDias(fechaInicio, fechaFin) : null;
      const diasEnel = computedDiasEnel;
      if (responsable === "ENEL" && fechaFin && computedDiasEnel === null && debugSample.length < 50) {
        const inicioKey = bogotaDateKey(fechaInicio);
        const finKey = bogotaDateKey(fechaFin);
        debugSample.push({
          fila: i + 1,
          orden: orderCode,
          nombreIncremento,
          motivo: "No se pudo calcular dias (Calendar no tiene inicio o fin)",
          fechaInicioRaw: asRawStr(getVal(row, "FECHA_INICIO")),
          fechaFinRaw: asRawStr(getVal(row, "FECHA_FIN")),
          inicioKey,
          finKey,
          inicioEnCalendar: calendarInicioMap.has(inicioKey),
          finEnCalendar: calendarFinMap.has(finKey)
        });
      }

      const key = `${orderCode}||${nombreIncremento}||${fechaInicio.toISOString()}`;
      latestByKey.set(key, {
        orderCode,
        tipo,
        origen,
        estOrigenEstLlegada,
        responsable,
        nombreIncremento,
        csStatus,
        fechaSolicitud,
        fechaAsignacion,
        fechaGestion,
        estadoAnterior,
        estadoActual,
        fechaInicio,
        fechaFin,
        cantidadIncrementos,
        flagFechaFin,
        diasEnel
      });

      successCount++;
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Fila ${i + 1}: ${msg}`);
    }

    if ((i + 1) % 2000 === 0 && input.onProgress) {
      await input.onProgress({ rows: i + 1, success: successCount, errors: errorCount });
    }
  }

  const codes = [...new Set([...latestByKey.values()].map((v) => v.orderCode))];
  const existingRows = codes.length
    ? await prisma.recorridoIncremento.findMany({
        where: { orderCode: { in: codes } },
        select: {
          orderCode: true,
          tipo: true,
          origen: true,
          estOrigenEstLlegada: true,
          responsable: true,
          nombreIncremento: true,
          csStatus: true,
          fechaSolicitud: true,
          fechaAsignacion: true,
          fechaGestion: true,
          estadoAnterior: true,
          estadoActual: true,
          fechaInicio: true,
          fechaFin: true,
          cantidadIncrementos: true,
          flagFechaFin: true,
          diasEnel: true
        }
      })
    : [];

  const existingMap = new Map<string, (typeof existingRows)[number]>();
  for (const r of existingRows) {
    const key = `${r.orderCode}||${r.nombreIncremento}||${r.fechaInicio.toISOString()}`;
    existingMap.set(key, r);
  }

  const unionLen = (intervals: Array<[number, number]>) => {
    const sorted = intervals
      .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
      .sort((a, b) => a[0] - b[0]);
    if (sorted.length === 0) return 0;
    let total = 0;
    let [cs, ce] = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const [s, e] = sorted[i];
      if (s <= ce) ce = Math.max(ce, e);
      else {
        total += ce - cs;
        cs = s;
        ce = e;
      }
    }
    total += ce - cs;
    return total;
  };

  const computeEnelUnionSumByOrder = <
    T extends {
      orderCode: string;
      nombreIncremento: string;
      fechaInicio: Date;
      responsable: string | null;
      diasEnel: number | null;
    },
  >(
    rows: T[]
  ) => {
    const byOrderAndInc = new Map<string, Array<[number, number]>>();
    for (const r of rows) {
      if (r.responsable !== "ENEL") continue;
      if (r.diasEnel == null) continue;
      const iKey = bogotaDateKey(r.fechaInicio);
      const startNum = calendarInicioMap.get(iKey);
      if (startNum === undefined) continue;
      const endNum = startNum + r.diasEnel;
      const key = `${r.orderCode}||${r.nombreIncremento}`;
      const arr = byOrderAndInc.get(key) ?? [];
      arr.push([startNum, endNum]);
      byOrderAndInc.set(key, arr);
    }
    const sumByOrder = new Map<string, number>();
    for (const [key, intervals] of byOrderAndInc.entries()) {
      const orderCode = key.split("||")[0] ?? "";
      if (!orderCode) continue;
      const raw = unionLen(intervals);
      const val = raw === 0 && intervals.length > 0 ? 1 : raw;
      sumByOrder.set(orderCode, (sumByOrder.get(orderCode) ?? 0) + val);
    }
    return sumByOrder;
  };

  const existingEnelSumByOrder = computeEnelUnionSumByOrder(existingRows);

  let createdCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;

  const creates: Array<Prisma.RecorridoIncrementoCreateManyInput> = [];
  const updates: Array<{ key: { orderCode: string; nombreIncremento: string; fechaInicio: Date }; data: Prisma.RecorridoIncrementoUpdateInput }> = [];

  for (const [key, row] of latestByKey.entries()) {
    const existing = existingMap.get(key);
    const newData = {
      orderCode: row.orderCode,
      tipo: row.tipo,
      origen: row.origen,
      estOrigenEstLlegada: row.estOrigenEstLlegada,
      responsable: row.responsable,
      nombreIncremento: row.nombreIncremento,
      csStatus: row.csStatus,
      fechaSolicitud: row.fechaSolicitud,
      fechaAsignacion: row.fechaAsignacion,
      fechaGestion: row.fechaGestion,
      estadoAnterior: row.estadoAnterior,
      estadoActual: row.estadoActual,
      fechaInicio: row.fechaInicio,
      fechaFin: row.fechaFin,
      cantidadIncrementos: row.cantidadIncrementos,
      flagFechaFin: row.flagFechaFin,
      diasEnel: row.diasEnel
    };

    if (!existing) {
      creates.push(newData);
      createdCount++;
      continue;
    }

    const before = {
      tipo: existing.tipo,
      origen: existing.origen,
      estOrigenEstLlegada: existing.estOrigenEstLlegada,
      responsable: existing.responsable,
      csStatus: existing.csStatus,
      fechaSolicitud: existing.fechaSolicitud ? existing.fechaSolicitud.toISOString() : null,
      fechaAsignacion: existing.fechaAsignacion ? existing.fechaAsignacion.toISOString() : null,
      fechaGestion: existing.fechaGestion ? existing.fechaGestion.toISOString() : null,
      estadoAnterior: existing.estadoAnterior,
      estadoActual: existing.estadoActual,
      fechaFin: existing.fechaFin ? existing.fechaFin.toISOString() : null,
      cantidadIncrementos: existing.cantidadIncrementos,
      flagFechaFin: existing.flagFechaFin,
      diasEnel: existing.diasEnel
    };
    const after = {
      tipo: newData.tipo,
      origen: newData.origen,
      estOrigenEstLlegada: newData.estOrigenEstLlegada,
      responsable: newData.responsable,
      csStatus: newData.csStatus,
      fechaSolicitud: newData.fechaSolicitud ? newData.fechaSolicitud.toISOString() : null,
      fechaAsignacion: newData.fechaAsignacion ? newData.fechaAsignacion.toISOString() : null,
      fechaGestion: newData.fechaGestion ? newData.fechaGestion.toISOString() : null,
      estadoAnterior: newData.estadoAnterior,
      estadoActual: newData.estadoActual,
      fechaFin: newData.fechaFin ? newData.fechaFin.toISOString() : null,
      cantidadIncrementos: newData.cantidadIncrementos,
      flagFechaFin: newData.flagFechaFin,
      diasEnel: newData.diasEnel
    };

    if (stableStringify(before) === stableStringify(after)) {
      unchangedCount++;
      continue;
    }

    updates.push({
      key: { orderCode: row.orderCode, nombreIncremento: row.nombreIncremento, fechaInicio: row.fechaInicio },
      data: newData
    });
    updatedCount++;
  }

  for (const group of chunk(creates, 50)) {
    if (group.length === 0) continue;
    await withRetry(() => prisma.recorridoIncremento.createMany({ data: group }));
  }

  for (const group of chunk(updates, 20)) {
    if (group.length === 0) continue;
    const ops = group.map((u) =>
      prisma.recorridoIncremento.update({
        where: {
          orderCode_nombreIncremento_fechaInicio: {
            orderCode: u.key.orderCode,
            nombreIncremento: u.key.nombreIncremento,
            fechaInicio: u.key.fechaInicio
          }
        },
        data: u.data
      })
    );
    await withRetry(() => prisma.$transaction(ops));
  }

  const newRows = codes.length
    ? await prisma.recorridoIncremento.findMany({
        where: { orderCode: { in: codes }, responsable: "ENEL", diasEnel: { not: null } },
        select: { orderCode: true, nombreIncremento: true, fechaInicio: true, fechaFin: true, diasEnel: true, responsable: true }
      })
    : [];

  const newEnelSumByOrder = computeEnelUnionSumByOrder(newRows);
  const enelWindowByOrder = new Map<string, { fechaInicio: string | null; fechaFin: string | null }>();
  for (const r of newRows) {
    if (r.fechaFin == null) continue;
    const inicio = r.fechaInicio ? new Date(r.fechaInicio).toISOString() : null;
    const fin = r.fechaFin ? new Date(r.fechaFin).toISOString() : null;
    if (!inicio || !fin) continue;
    const curr = enelWindowByOrder.get(r.orderCode) ?? { fechaInicio: null, fechaFin: null };
    const nextInicio =
      !curr.fechaInicio || new Date(inicio).getTime() < new Date(curr.fechaInicio).getTime() ? inicio : curr.fechaInicio;
    const nextFin = !curr.fechaFin || new Date(fin).getTime() > new Date(curr.fechaFin).getTime() ? fin : curr.fechaFin;
    enelWindowByOrder.set(r.orderCode, { fechaInicio: nextInicio, fechaFin: nextFin });
  }

  if (codes.length > 0) {
    const orders = await prisma.workOrder.findMany({
      where: { code: { in: codes } },
      select: { id: true, code: true, status: true }
    });
    const orderIdMap = new Map(orders.map((o) => [o.code, o]));

    const existingHistory = await prisma.workOrderHistory.findMany({
      where: { workOrderId: { in: orders.map((o) => o.id) }, note: "Recorrido Incrementos (ENEL)" },
      orderBy: { changedAt: "desc" },
      select: { id: true, workOrderId: true }
    });
    const latestHistoryByWorkOrderId = new Map<string, string>();
    for (const h of existingHistory) {
      if (!latestHistoryByWorkOrderId.has(h.workOrderId)) latestHistoryByWorkOrderId.set(h.workOrderId, h.id);
    }

    const creates: Array<Prisma.WorkOrderHistoryCreateManyInput> = [];
    const updates: Array<{ id: string; data: Prisma.WorkOrderHistoryUpdateInput }> = [];

    for (const orderCode of codes) {
      const o = orderIdMap.get(orderCode);
      if (!o) continue;
      const window = enelWindowByOrder.get(orderCode);
      if (!window?.fechaInicio || !window?.fechaFin) continue;

      const before = existingEnelSumByOrder.get(orderCode) ?? 0;
      const after = newEnelSumByOrder.get(orderCode) ?? 0;
      const noteDetail = `DiasENEL=${after}; Antes=${before}`;

      const existingId = latestHistoryByWorkOrderId.get(o.id);
      if (existingId) {
        updates.push({
          id: existingId,
          data: {
            toStatus: o.status,
            noteDetail,
            fechaInicio: window.fechaInicio,
            fechaFin: window.fechaFin,
            changedBy: { connect: { id: input.userId } }
          }
        });
      } else {
        creates.push({
          workOrderId: o.id,
          toStatus: o.status,
          note: "Recorrido Incrementos (ENEL)",
          noteDetail,
          fechaInicio: window.fechaInicio,
          fechaFin: window.fechaFin,
          changedById: input.userId
        });
      }
    }

    for (const group of chunk(creates, 200)) {
      if (group.length === 0) continue;
      await withRetry(() => prisma.workOrderHistory.createMany({ data: group }));
    }
    for (const group of chunk(updates, 50)) {
      if (group.length === 0) continue;
      await withRetry(() =>
        prisma.$transaction(group.map((u) => prisma.workOrderHistory.update({ where: { id: u.id }, data: u.data })))
      );
    }
  }

  if (input.onProgress) {
    await input.onProgress({ rows: input.data.length, success: successCount, errors: errorCount });
  }

  return {
    message: `Recorrido Incrementos: ${createdCount} creadas, ${updatedCount} actualizadas, ${unchangedCount} sin cambios.`,
    count: successCount,
    updated: updatedCount,
    created: createdCount,
    unchanged: unchangedCount,
    errors: errorCount,
    errorDetails: rowErrors,
    debugSample
  };
}

async function processLevantamientoJob(input: {
  data: Record<string, unknown>[];
  userId: string;
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let successCount = 0;
  let errorCount = 0;
  let createdCount = 0;
  let updatedCount = 0;
  const rowErrors: string[] = [];

  const normalizeHeader = (value: string) =>
    value
      .split("\u0000")
      .join("")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ");

  const getVal = (row: Record<string, unknown>, name: string) => {
    const target = normalizeHeader(name);
    const key = Object.keys(row).find((k) => normalizeHeader(k) === target);
    return key ? row[key] : undefined;
  };

  const getValAny = (row: Record<string, unknown>, names: string[]) => {
    for (const n of names) {
      const v = getVal(row, n);
      if (v !== undefined) return v;
    }
    return undefined;
  };

  const parseText = (val: unknown) => {
    if (val === null || val === undefined) return null;
    const s = String(val).split("\u0000").join("").trim();
    return s ? s : null;
  };

  const parseDate = (val: unknown) => parseFlexibleDateCandidates(val)[0] ?? null;

  const codes = input.data
    .map((row) => parseText(getValAny(row, ["Orden Trabajo", "Orden de Trabajo", "Orden", "Orden trabajo"])))
    .filter((v): v is string => typeof v === "string" && v.length > 0);

  const existing = new Set<string>();
  const existingOrders = new Set<string>();
  const chunk = <T,>(arr: T[], size: number) => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  const uniqueCodes = [...new Set(codes)];
  for (const group of chunk(uniqueCodes, 500)) {
    const rows = await prisma.levantamiento.findMany({
      where: { orderCode: { in: group } },
      select: { orderCode: true }
    });
    for (const r of rows) existing.add(r.orderCode);
  }

  for (const group of chunk(uniqueCodes, 500)) {
    const rows = await prisma.workOrder.findMany({
      where: { code: { in: group } },
      select: { code: true }
    });
    for (const r of rows) existingOrders.add(r.code);
  }

  const missingOrders = uniqueCodes.filter((c) => !existingOrders.has(c));
  for (const group of chunk(missingOrders, 500)) {
    if (group.length === 0) continue;
    await prisma.workOrder.createMany({
      data: group.map((code) => ({
        code,
        title: `OT ${code}`,
        status: "CREATED",
        createdById: input.userId
      })),
      skipDuplicates: true
    });
    for (const c of group) existingOrders.add(c);
  }

  for (let i = 0; i < input.data.length; i++) {
    const row = input.data[i];
    try {
      const orderCode = parseText(getValAny(row, ["Orden Trabajo", "Orden de Trabajo", "Orden", "Orden trabajo"]));
      if (!orderCode) {
        errorCount++;
        rowErrors.push(`Fila ${i + 1}: Falta Orden Trabajo`);
        continue;
      }

      const payload = {
        nivelTension: parseText(getValAny(row, ["Nivel de Tensión", "Nivel de Tension", "Nivel de tensiÃ³n"])),
        tipo: parseText(getVal(row, "Tipo")),
        unidadSolicitante: parseText(getVal(row, "Unidad Solicitante")),
        proyecto: parseText(getVal(row, "Proyecto")),
        estado: parseText(getVal(row, "Estado")),
        subestado: parseText(getValAny(row, ["Subestado", "Sub Estado"])),
        subestacion: parseText(getValAny(row, ["Subestación", "Subestacion", "SubestaciÃ³n"])),
        circuito: parseText(getVal(row, "Circuito")),
        noCd: parseText(getValAny(row, ["No Cd", "No CD", "No. Cd", "No. CD", "NoCd"])),
        direccion: parseText(getValAny(row, ["Direccion", "Dirección", "DirecciÃ³n"])),
        municipio: parseText(getVal(row, "Municipio")),
        zona: parseText(getVal(row, "Zona")),
        alcance: parseText(getVal(row, "Alcance")),
        fechaSolicitud: parseDate(getValAny(row, ["Fecha Solicitud", "Fecha solicitud"])),
        fechaAprobacionAlcanceSt: parseDate(getValAny(row, ["Fecha Aprobación Alcance ST", "Fecha Aprobacion Alcance ST"])),
        fechaEstimacionCostos: parseDate(getValAny(row, ["Fecha Estimación de Costos", "Fecha Estimacion de Costos"])),
        fechaAprobacionValorizacionSt: parseDate(
          getValAny(row, ["Fecha Aprobación Valorización ST", "Fecha Aprobacion Valorizacion ST", "Fecha Aprobación Valorizacion ST"])
        ),
        fechaPrevalidacion: parseDate(getValAny(row, ["Fecha Prevalidación", "Fecha Prevalidacion"])),
        fechaAsignacion: parseDate(getValAny(row, ["Fecha Asignación", "Fecha Asignacion", "Fecha asignaciÃ³n"])),
        fechaPrimerElemento: parseDate(getValAny(row, ["Fecha Primer Elemento", "Fecha primer elemento"])),
        fechaEntregaPostproceso: parseDate(getValAny(row, ["Fecha Entrega Postproceso", "Fecha entrega postproceso"])),
        fechaAprobacionPostproceso: parseDate(getValAny(row, ["Fecha Aprobacion Postproceso", "Fecha Aprobación Postproceso"])),
        fechaGestion: parseDate(getValAny(row, ["Fecha Gestión", "Fecha Gestion", "Fecha gestiÃ³n"])),
        fechaDevolucion: parseDate(getValAny(row, ["Fecha Devolución", "Fecha Devolucion"])),
        usuarioSolicitante: parseText(getValAny(row, ["Usuario Solicitante", "Usuario solicitante"])),
        usuarioAsigna: parseText(getValAny(row, ["Usuario Asigna", "Usuario asigna"])),
        gestor: parseText(getValAny(row, ["Gestor", "Gestor "])),
        observacionGestor: parseText(getValAny(row, ["Observación Gestor", "Observacion Gestor"])),
        cuadrilla: parseText(getVal(row, "Cuadrilla"))
      };

      const { fechaEntregaPostproceso, ...payloadBase } = payload;
      const updatePayload = {
        ...payloadBase,
        ...(fechaEntregaPostproceso ? { fechaEntregaPostproceso } : {})
      };

      const existed = existing.has(orderCode);
      await prisma.levantamiento.upsert({ select: { id: true },
        where: { orderCode },
        create: { orderCode, ...payload },
        update: updatePayload
      });

      successCount++;
      if (existed) updatedCount++;
      else {
        createdCount++;
        existing.add(orderCode);
      }
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i + 1}: ${msg}`);
    }

    if ((i + 1) % 500 === 0 && input.onProgress) {
      await input.onProgress({ rows: i + 1, success: successCount, errors: errorCount });
    }
  }

  if (input.onProgress) {
    await input.onProgress({ rows: input.data.length, success: successCount, errors: errorCount });
  }

  return {
    message: `Levantamiento: ${createdCount} creadas, ${updatedCount} actualizadas.`,
    count: successCount,
    updated: updatedCount,
    created: createdCount,
    errors: errorCount,
    errorDetails: rowErrors
  };
}

async function processEntregaLevantamientoJob(input: {
  data: Record<string, unknown>[];
  userId: string;
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let successCount = 0;
  let errorCount = 0;
  let createdCount = 0;
  let updatedCount = 0;
  const rowErrors: string[] = [];

  const normalizeHeader = (value: string) =>
    value
      .split("\u0000")
      .join("")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ");

  const getVal = (row: Record<string, unknown>, name: string) => {
    const target = normalizeHeader(name);
    const key = Object.keys(row).find((k) => normalizeHeader(k) === target);
    return key ? row[key] : undefined;
  };

  const getValAny = (row: Record<string, unknown>, names: string[]) => {
    for (const n of names) {
      const v = getVal(row, n);
      if (v !== undefined) return v;
    }
    return undefined;
  };

  const parseText = (val: unknown) => {
    if (val === null || val === undefined) return null;
    const s = String(val).split("\u0000").join("").trim();
    return s ? s : null;
  };

  const buildEntregaKey = (tipoOt: string | null, entrega: string | null) => {
    const t = (tipoOt ?? "").trim();
    const e = (entrega ?? "").trim();
    if (!t || !e) return null;
    const prefix = t.slice(0, 4).toUpperCase();
    return `${prefix}_${e}`;
  };

  const codes = input.data
    .map((row) => parseText(getValAny(row, ["CLONADA", "Clonada"])))
    .filter((v): v is string => typeof v === "string" && v.length > 0);

  const uniqueCodes = [...new Set(codes)];
  const existingOrders = new Set<string>();
  const existingLevantamientos = new Set<string>();
  const chunk = <T,>(arr: T[], size: number) => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  for (const group of chunk(uniqueCodes, 500)) {
    const rows = await prisma.workOrder.findMany({
      where: { code: { in: group } },
      select: { code: true }
    });
    for (const r of rows) existingOrders.add(r.code);
  }

  const missingOrders = uniqueCodes.filter((c) => !existingOrders.has(c));
  for (const group of chunk(missingOrders, 500)) {
    if (group.length === 0) continue;
    await prisma.workOrder.createMany({
      data: group.map((code) => ({
        code,
        title: `OT ${code}`,
        status: "CREATED",
        createdById: input.userId
      })),
      skipDuplicates: true
    });
    for (const c of group) existingOrders.add(c);
  }

  for (const group of chunk(uniqueCodes, 500)) {
    const rows = await prisma.levantamiento.findMany({
      where: { orderCode: { in: group } },
      select: { orderCode: true }
    });
    for (const r of rows) existingLevantamientos.add(r.orderCode);
  }

  for (let i = 0; i < input.data.length; i++) {
    const row = input.data[i];
    try {
      const orderCode = parseText(getValAny(row, ["CLONADA", "Clonada"]));
      if (!orderCode) {
        errorCount++;
        rowErrors.push(`Fila ${i + 1}: Falta CLONADA`);
        continue;
      }

      const entrega = parseText(getValAny(row, ["Entrega", "ENTREGA"]));
      const tipoOt = parseText(getValAny(row, ["TIPO OT.", "TIPO OT", "Tipo OT.", "Tipo OT"]));
      const entregaKey = buildEntregaKey(tipoOt, entrega);

      const createData = {
        orderCode,
        ...(entrega ? { entregaLevantamiento: entrega } : {}),
        ...(tipoOt ? { tipoOtLevantamiento: tipoOt } : {}),
        ...(entregaKey ? { entregaKeyLevantamiento: entregaKey } : {})
      };

      const updateData = {
        ...(entrega ? { entregaLevantamiento: entrega } : {}),
        ...(tipoOt ? { tipoOtLevantamiento: tipoOt } : {}),
        ...(entregaKey ? { entregaKeyLevantamiento: entregaKey } : {})
      };

      const existed = existingLevantamientos.has(orderCode);
      await prisma.levantamiento.upsert({ select: { id: true },
        where: { orderCode },
        create: createData,
        update: updateData
      });

      successCount++;
      if (existed) updatedCount++;
      else {
        createdCount++;
        existingLevantamientos.add(orderCode);
      }
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i + 1}: ${msg}`);
    }

    if ((i + 1) % 500 === 0 && input.onProgress) {
      await input.onProgress({ rows: i + 1, success: successCount, errors: errorCount });
    }
  }

  if (input.onProgress) {
    await input.onProgress({ rows: input.data.length, success: successCount, errors: errorCount });
  }

  return {
    message: `Entrega Levantamiento: ${createdCount} creadas, ${updatedCount} actualizadas.`,
    count: successCount,
    updated: updatedCount,
    created: createdCount,
    errors: errorCount,
    errorDetails: rowErrors
  };
}

async function processModeloCategoriaMbJob(input: {
  data: Record<string, unknown>[];
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let successCount = 0;
  let errorCount = 0;
  const rowErrors: string[] = [];

  const normalizeHeader = (value: string) =>
    value
      .split("\u0000")
      .join("")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  const getValAny = (row: Record<string, unknown>, names: string[]) => {
    const keys = Object.keys(row);
    for (const name of names) {
      const target = normalizeHeader(name);
      const key = keys.find((k) => normalizeHeader(k) === target);
      if (key) return row[key];
    }
    return undefined;
  };

  const parseText = (val: unknown) => {
    if (val === null || val === undefined) return null;
    const s = String(val).split("\u0000").join("").trim();
    return s ? s : null;
  };

  const rows = input.data
    .map((r) => ({
      categoria: parseText(getValAny(r, ["Categoria"])),
      descripcionCategoria: parseText(getValAny(r, ["Descripcion Categoria", "Descripción Categoria"])),
      sigla: parseText(getValAny(r, ["Sigla"])),
      denominacionFabricante: parseText(getValAny(r, ["Denominacion Fabricante", "Denominación Fabricante"])),
      tipoComp: parseText(getValAny(r, ["Tipo Comp.", "Tipo Comp", "Tipo componente"])),
      descripcionTipo: parseText(getValAny(r, ["Descripcion Tipo", "Descripción Tipo"])),
      tabUnif: parseText(getValAny(r, ["Tab. Unif.", "Tab Unif", "Tab Unif."])),
      tipoUnifCodMaterial: parseText(getValAny(r, ["Tipo.Unif.+Cod. Material", "Tipo Unif Cod Material"])),
      codMod: parseText(getValAny(r, ["Cod. Mod.", "Cod Mod", "Cod. Mod"])),
      modelo: parseText(getValAny(r, ["Modelo"]))
    }))
    .filter((r) =>
      [
        r.categoria,
        r.descripcionCategoria,
        r.sigla,
        r.denominacionFabricante,
        r.tipoComp,
        r.descripcionTipo,
        r.tabUnif,
        r.tipoUnifCodMaterial,
        r.codMod,
        r.modelo
      ].some((v) => typeof v === "string" && v.trim())
    );

  await prisma.modeloCategoriaMb.deleteMany({});

  const chunk = <T,>(arr: T[], size: number) => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  for (let i = 0; i < rows.length; i++) {
    try {
      void i;
      successCount++;
      if ((i + 1) % 1000 === 0 && input.onProgress) {
        await input.onProgress({ rows: i + 1, success: successCount, errors: errorCount });
      }
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i + 1}: ${msg}`);
    }
  }

  for (const group of chunk(rows, 1000)) {
    if (group.length === 0) continue;
    await prisma.modeloCategoriaMb.createMany({ data: group });
  }

  if (input.onProgress) {
    await input.onProgress({ rows: rows.length, success: successCount, errors: errorCount });
  }

  return {
    message: `Modelo Categoría MB: ${rows.length} cargados.`,
    count: successCount,
    updated: 0,
    created: rows.length,
    errors: errorCount,
    errorDetails: rowErrors
  };
}

async function processCircuitosSubestacionesJob(input: {
  data: Record<string, unknown>[];
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let successCount = 0;
  let errorCount = 0;
  const rowErrors: string[] = [];

  const normalizeHeader = (value: string) =>
    value
      .split("\u0000")
      .join("")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  const getValAny = (row: Record<string, unknown>, names: string[]) => {
    const keys = Object.keys(row);
    for (const name of names) {
      const target = normalizeHeader(name);
      const key = keys.find((k) => normalizeHeader(k) === target);
      if (key) return row[key];
    }
    return undefined;
  };

  const parseText = (val: unknown) => {
    if (val === null || val === undefined) return null;
    const s = String(val).split("\u0000").join("").trim();
    return s ? s : null;
  };

  const rows = input.data
    .map((r) => ({
      codCircuito: parseText(getValAny(r, ["COD_CIRCUITO", "Cod_circuito", "COD CIRCUITO", "Cod circuito"])),
      nomCircuito: parseText(getValAny(r, ["NOM_CIRCUITO", "Nom_circuito", "NOM CIRCUITO", "Nom circuito"])),
      nomSubestacion: parseText(getValAny(r, ["NOM_SUBESTACION", "Nom_subestacion", "NOM SUBESTACION", "Nom subestacion"]))
    }))
    .filter((r) => typeof r.codCircuito === "string" && r.codCircuito.trim())
    .map((r) => ({
      codCircuito: r.codCircuito!.trim(),
      nomCircuito: r.nomCircuito,
      nomSubestacion: r.nomSubestacion
    }));

  await prisma.circuitoSubestacion.deleteMany({});

  const mergedByCode = new Map<string, { codCircuito: string; nomCircuito: string | null; nomSubestacion: string | null }>();
  let duplicatesMerged = 0;
  for (let i = 0; i < rows.length; i++) {
    try {
      const r = rows[i]!;
      const existing = mergedByCode.get(r.codCircuito);
      if (existing) {
        duplicatesMerged++;
        mergedByCode.set(r.codCircuito, {
          codCircuito: r.codCircuito,
          nomCircuito: r.nomCircuito ?? existing.nomCircuito,
          nomSubestacion: r.nomSubestacion ?? existing.nomSubestacion
        });
      } else {
        mergedByCode.set(r.codCircuito, r);
      }
      successCount++;
      if ((i + 1) % 1000 === 0 && input.onProgress) {
        await input.onProgress({ rows: i + 1, success: successCount, errors: errorCount });
      }
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i + 1}: ${msg}`);
    }
  }

  const uniqueRows = Array.from(mergedByCode.values());

  const chunk = <T,>(arr: T[], size: number) => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  for (const group of chunk(uniqueRows, 1000)) {
    if (group.length === 0) continue;
    await prisma.circuitoSubestacion.createMany({ data: group, skipDuplicates: true });
  }

  if (input.onProgress) {
    await input.onProgress({ rows: rows.length, success: successCount, errors: errorCount });
  }

  return {
    message: `Circuitos/Subestaciones: ${uniqueRows.length} cargados.${duplicatesMerged > 0 ? ` (${duplicatesMerged} duplicados de COD_CIRCUITO unificados)` : ""}`,
    count: successCount,
    updated: 0,
    created: uniqueRows.length,
    errors: errorCount,
    errorDetails: rowErrors
  };
}

async function processUnidadesTerritorialesJob(input: {
  data: Record<string, unknown>[];
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let successCount = 0;
  let errorCount = 0;
  const rowErrors: string[] = [];

  const normalizeHeader = (value: string) =>
    value
      .split("\u0000")
      .join("")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  const getValAny = (row: Record<string, unknown>, names: string[]) => {
    const keys = Object.keys(row);
    for (const name of names) {
      const target = normalizeHeader(name);
      const key = keys.find((k) => normalizeHeader(k) === target);
      if (key) return row[key];
    }
    return undefined;
  };

  const parseText = (val: unknown) => {
    if (val === null || val === undefined) return null;
    const s = String(val).split("\u0000").join("").trim();
    return s ? s : null;
  };

  const rows = input.data
    .map((r) => ({
      municipio: parseText(getValAny(r, ["MUNICIPIO", "Municipio"])),
      terDesc: parseText(getValAny(r, ["TER_DESC", "TER DESC", "Ter_desc", "Ter desc"])),
      orgDesc: parseText(getValAny(r, ["ORG_DESC", "ORG DESC", "Org_desc", "Org desc"]))
    }))
    .filter((r) =>
      [r.municipio, r.terDesc, r.orgDesc].some((v) => typeof v === "string" && v.trim())
    );

  await prisma.unidadTerritorial.deleteMany({});

  const chunk = <T,>(arr: T[], size: number) => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  for (let i = 0; i < rows.length; i++) {
    try {
      void i;
      successCount++;
      if ((i + 1) % 1000 === 0 && input.onProgress) {
        await input.onProgress({ rows: i + 1, success: successCount, errors: errorCount });
      }
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i + 1}: ${msg}`);
    }
  }

  for (const group of chunk(rows, 1000)) {
    if (group.length === 0) continue;
    await prisma.unidadTerritorial.createMany({ data: group });
  }

  if (input.onProgress) {
    await input.onProgress({ rows: rows.length, success: successCount, errors: errorCount });
  }

  return {
    message: `Unidades territoriales: ${rows.length} cargados.`,
    count: successCount,
    updated: 0,
    created: rows.length,
    errors: errorCount,
    errorDetails: rowErrors
  };
}

async function processComponentesAtJob(input: {
  data: Record<string, unknown>[];
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let successCount = 0;
  let errorCount = 0;
  const rowErrors: string[] = [];

  const normalizeHeader = (value: string) =>
    value
      .split("\u0000")
      .join("")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  const getValAny = (row: Record<string, unknown>, names: string[]) => {
    const keys = Object.keys(row);
    for (const name of names) {
      const target = normalizeHeader(name);
      const key = keys.find((k) => normalizeHeader(k) === target);
      if (key) return row[key];
    }
    return undefined;
  };

  const parseText = (val: unknown) => {
    if (val === null || val === undefined) return null;
    const s = String(val).split("\u0000").join("").trim();
    return s ? s : null;
  };

  const parseDate = (val: unknown) => {
    if (val === null || val === undefined) return null;
    if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
    if (typeof val === "number" && Number.isFinite(val)) {
      const ms = Math.round((val - 25569) * 86400 * 1000);
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const s = String(val).split("\u0000").join("").trim();
    if (!s) return null;
    const m = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
    if (m) {
      const dd = parseInt(m[1], 10);
      const mm = parseInt(m[2], 10);
      let yy = parseInt(m[3], 10);
      if (yy < 100) yy = yy + 2000;
      const hh = m[4] ? parseInt(m[4], 10) : 0;
      const mi = m[5] ? parseInt(m[5], 10) : 0;
      const ss = m[6] ? parseInt(m[6], 10) : 0;
      const d = new Date(yy, mm - 1, dd, hh, mi, ss, 0);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  const first = input.data[0] ?? {};
  const firstKeys = Object.keys(first).map(normalizeHeader);
  const hasRotuloOrCodigo = firstKeys.includes("rotulo") || firstKeys.includes("codigo");
  const hasEstadoHeader = firstKeys.includes("estado");
  if (!hasRotuloOrCodigo) {
    return {
      message: "Componentes AT: no se encontraron columnas ROTULO/CODIGO.",
      count: 0,
      updated: 0,
      created: 0,
      errors: 1,
      errorDetails: ["Falta columna ROTULO (requerida)."]
    };
  }

  const parsedRows = input.data
    .map((r, idx) => ({
      __row: idx + 1,
      rotulo:
        parseText(getValAny(r, ["ROTULO", "Rótulo", "Rotulo", "CODIGO", "Código", "Codigo"]))?.trim() ?? null,
      fechaAsignacionEnel: parseDate(
        getValAny(r, [
          "FECHA ASIGNACION ENEL",
          "FECHA_ASIGNACION_ENEL",
          "FECHA ASIGNA ENEL",
          "FECHA_ASIGNA_ENEL",
          "Fecha asignacion enel",
          "Fecha asigna ENEL",
          "Fecha Asigna ENEL"
        ])
      ),
      tipo: parseText(getValAny(r, ["TIPO", "Tipo"]))?.trim() ?? null,
      tecnologo: parseText(getValAny(r, ["TECNOLOGO", "Tecnologo", "Tecnólogo"]))?.trim() ?? null,
      fechaAsignacion: parseDate(getValAny(r, ["FECHA ASIGNACION", "FECHA_ASIGNACION", "Fecha asignacion"])),
      fechaInstalacion: parseDate(
        getValAny(r, ["FECHA DE INSTALACION", "FECHA_INSTALACION", "Fecha de instalacion", "Fecha instalacion"])
      ),
      estado: (() => {
        const raw = parseText(getValAny(r, ["ESTADO", "Estado"]))?.trim() ?? null;
        if (!hasEstadoHeader) return "DISPONIBLE";
        return raw && raw.trim() ? raw : "DISPONIBLE";
      })()
    }))
    .filter((r) => typeof r.rotulo === "string" && r.rotulo.trim());

  if (parsedRows.length === 0) {
    return {
      message: "Componentes AT: no se encontraron filas válidas (ROTULO vacío).",
      count: 0,
      updated: 0,
      created: 0,
      errors: 1,
      errorDetails: ["No se encontró ningún ROTULO con valor."]
    };
  }

  const merged = new Map<
    string,
    {
      rotulo: string;
      fechaAsignacionEnel: Date | null;
      tipo: string | null;
      tecnologo: string | null;
      fechaAsignacion: Date | null;
      fechaInstalacion: Date | null;
      estado: string | null;
    }
  >();
  let duplicatesMerged = 0;
  for (let i = 0; i < parsedRows.length; i++) {
    try {
      const r = parsedRows[i]!;
      const existing = merged.get(r.rotulo!);
      if (existing) {
        duplicatesMerged++;
        merged.set(r.rotulo!, {
          rotulo: r.rotulo!,
          fechaAsignacionEnel: r.fechaAsignacionEnel ?? existing.fechaAsignacionEnel,
          tipo: r.tipo ?? existing.tipo,
          tecnologo: r.tecnologo ?? existing.tecnologo,
          fechaAsignacion: r.fechaAsignacion ?? existing.fechaAsignacion,
          fechaInstalacion: r.fechaInstalacion ?? existing.fechaInstalacion,
          estado: r.estado ?? existing.estado
        });
      } else {
        merged.set(r.rotulo!, {
          rotulo: r.rotulo!,
          fechaAsignacionEnel: r.fechaAsignacionEnel,
          tipo: r.tipo,
          tecnologo: r.tecnologo,
          fechaAsignacion: r.fechaAsignacion,
          fechaInstalacion: r.fechaInstalacion,
          estado: r.estado
        });
      }

      successCount++;
      if ((i + 1) % 1000 === 0 && input.onProgress) {
        await input.onProgress({ rows: i + 1, success: successCount, errors: errorCount });
      }
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error en fila ${i + 1}: ${msg}`);
    }
  }

  const uniqueRows = Array.from(merged.values());
  await prisma.asignacionCompAt.deleteMany({});

  const chunk = <T,>(arr: T[], size: number) => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  for (const group of chunk(uniqueRows, 1000)) {
    if (group.length === 0) continue;
    await prisma.asignacionCompAt.createMany({ data: group, skipDuplicates: true });
  }

  if (input.onProgress) {
    await input.onProgress({ rows: parsedRows.length, success: successCount, errors: errorCount });
  }

  return {
    message: `Componentes AT: ${uniqueRows.length} cargados.${duplicatesMerged > 0 ? ` (${duplicatesMerged} duplicados de ROTULO unificados)` : ""}`,
    count: successCount,
    updated: 0,
    created: uniqueRows.length,
    errors: errorCount,
    errorDetails: rowErrors
  };
}

async function processBacklogJob(input: {
  data: Record<string, unknown>[];
  userId?: string;
  onProgress?: (progress: { rows: number; success: number; errors: number }) => Promise<void>;
}) {
  let errorCount = 0;
  const rowErrors: string[] = [];

  const normalizeHeader = (value: string) =>
    value
      .split("\u0000")
      .join("")
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  const getValAny = (row: Record<string, unknown>, names: string[]) => {
    const keys = Object.keys(row);
    for (const name of names) {
      const target = normalizeHeader(name);
      const key = keys.find((k) => normalizeHeader(k) === target);
      if (key) return row[key];
    }
    return undefined;
  };

  const parseText = (val: unknown) => {
    if (val === null || val === undefined) return null;
    const s = String(val).split("\u0000").join("").trim();
    return s ? s : null;
  };

  const parseDate = (val: unknown) => {
    if (val === null || val === undefined) return null;
    if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
    if (typeof val === "number" && Number.isFinite(val)) {
      const ms = Math.round((val - 25569) * 86400 * 1000);
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const s = String(val).split("\u0000").join("").trim();
    if (!s) return null;
    const m = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
    if (m) {
      const dd = parseInt(m[1], 10);
      const mm = parseInt(m[2], 10);
      let yy = parseInt(m[3], 10);
      if (yy < 100) yy = yy + 2000;
      const hh = m[4] ? parseInt(m[4], 10) : 0;
      const mi = m[5] ? parseInt(m[5], 10) : 0;
      const ss = m[6] ? parseInt(m[6], 10) : 0;
      const d = new Date(yy, mm - 1, dd, hh, mi, ss, 0);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  const first = input.data[0] ?? {};
  const firstKeys = Object.keys(first).map(normalizeHeader);
  const hasOt = firstKeys.some((k) => k === "ot" || k === "orden de trabajo" || k === "orden");
  if (!hasOt) {
    return {
      message: "Backlog: no se encontró la columna OT.",
      count: 0,
      created: 0,
      omitted: 0,
      errors: 1,
      errorDetails: ["Falta la columna OT (requerida)."]
    };
  }

  const parsedRows = input.data
    .map((r) => ({
      orderCode: (parseText(getValAny(r, ["OT", "Orden de trabajo", "Orden"])) ?? "").trim(),
      nivel: parseText(getValAny(r, ["Nivel"])),
      fechaSolicitud: parseDate(getValAny(r, ["Fecha Solicitud"])),
      origen: parseText(getValAny(r, ["Origen"])),
      gestor: parseText(getValAny(r, ["Gestor"])),
      estado: parseText(getValAny(r, ["Estado"])),
      subestado: parseText(getValAny(r, ["Subestado"])),
      nombreIncrementoSait: parseText(getValAny(r, ["Nombre incremento_SAIT", "Nombre incremento SAIT"])),
      estadoInc: parseText(getValAny(r, ["ESTADO_INC", "Estado INC"])),
      categoria: parseText(getValAny(r, ["CATEGORIA", "Categoría"])),
      etInc2: parseText(getValAny(r, ["ET_INC_2", "ET INC 2"])),
      catg2: parseText(getValAny(r, ["CATG_2", "CATG 2"])),
      error1: parseText(getValAny(r, ["ERROR 1"])),
      error22: parseText(getValAny(r, ["ERROR 22"])),
      ticket: parseText(getValAny(r, ["TICKET"])),
      etTicket: parseText(getValAny(r, ["ET_TICKET", "ET TICKET"])),
      dependencia: parseText(getValAny(r, ["DEPENDENCIA"])),
      etDepe: parseText(getValAny(r, ["ET_DEPE", "ET DEPE"])),
      responsable: parseText(getValAny(r, ["RESPONSABLE"])),
      nota: parseText(getValAny(r, ["NOTA"])),
      fechaReporte: parseDate(getValAny(r, ["FECHA REPORTE", "Fecha Reporte"]))
    }))
    .filter((r) => r.orderCode);

  if (parsedRows.length === 0) {
    return {
      message: "Backlog: no se encontraron filas válidas (OT vacío).",
      count: 0,
      created: 0,
      omitted: 0,
      errors: 1,
      errorDetails: ["No se encontró ningún valor en la columna OT."]
    };
  }

  // Cruzar con las órdenes existentes por número de orden (OT -> WorkOrder.code)
  const codes = Array.from(new Set(parsedRows.map((r) => r.orderCode)));
  const orderByCode = new Map<string, { id: string; status: WorkOrderStatus }>();
  for (let i = 0; i < codes.length; i += 1000) {
    const slice = codes.slice(i, i + 1000);
    const found = await prisma.workOrder.findMany({
      where: { code: { in: slice } },
      select: { id: true, code: true, status: true }
    });
    for (const f of found) orderByCode.set(f.code, { id: f.id, status: f.status });
  }
  const existingCodes = new Set(orderByCode.keys());

  const matched = parsedRows.filter((r) => existingCodes.has(r.orderCode));
  const omitted = parsedRows.length - matched.length;

  const chunk = <T,>(arr: T[], size: number) => {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  // Clave de la "novedad" (OT + Nombre incremento_SAIT) y firma de valores para detectar cambios
  const keyOf = (r: { orderCode: string; nombreIncrementoSait: string | null }) =>
    `${r.orderCode}\u0000${r.nombreIncrementoSait ?? ""}`;
  const signatureOf = (r: {
    nivel: string | null;
    fechaSolicitud: Date | null;
    origen: string | null;
    gestor: string | null;
    estado: string | null;
    subestado: string | null;
    nombreIncrementoSait: string | null;
    estadoInc: string | null;
    categoria: string | null;
    etInc2: string | null;
    catg2: string | null;
    error1: string | null;
    error22: string | null;
    ticket: string | null;
    etTicket: string | null;
    dependencia: string | null;
    etDepe: string | null;
    responsable: string | null;
    nota: string | null;
    fechaReporte: Date | null;
  }) =>
    JSON.stringify([
      r.nivel,
      r.fechaSolicitud ? r.fechaSolicitud.toISOString() : null,
      r.origen,
      r.gestor,
      r.estado,
      r.subestado,
      r.nombreIncrementoSait,
      r.estadoInc,
      r.categoria,
      r.etInc2,
      r.catg2,
      r.error1,
      r.error22,
      r.ticket,
      r.etTicket,
      r.dependencia,
      r.etDepe,
      r.responsable,
      r.nota,
      r.fechaReporte ? r.fechaReporte.toISOString() : null
    ]);

  // Un solo registro por novedad dentro del mismo archivo
  const incoming = new Map<string, (typeof matched)[number]>();
  for (const r of matched) incoming.set(keyOf(r), r);

  // Registros abiertos (sin fecha fin) de las órdenes incluidas en el cargue
  const openByKey = new Map<string, { id: string; signature: string }>();
  for (const group of chunk(codes, 500)) {
    const open = await prisma.backlog.findMany({
      where: { orderCode: { in: group }, fechaFin: null },
      select: {
        id: true,
        orderCode: true,
        nivel: true,
        fechaSolicitud: true,
        origen: true,
        gestor: true,
        estado: true,
        subestado: true,
        nombreIncrementoSait: true,
        estadoInc: true,
        categoria: true,
        etInc2: true,
        catg2: true,
        error1: true,
        error22: true,
        ticket: true,
        etTicket: true,
        dependencia: true,
        etDepe: true,
        responsable: true,
        nota: true,
        fechaReporte: true
      }
    });
    for (const o of open) openByKey.set(keyOf(o), { id: o.id, signature: signatureOf(o) });
  }

  const now = new Date();
  const toCreate: (typeof matched)[number][] = [];
  const toClose: string[] = [];
  let closedOnChange = 0;

  for (const [key, row] of incoming) {
    const current = openByKey.get(key);
    if (!current) {
      toCreate.push(row);
      continue;
    }
    if (current.signature === signatureOf(row)) continue; // fila igual -> no duplicar
    toClose.push(current.id); // cambió -> cerrar el anterior y abrir uno nuevo
    toCreate.push(row);
    closedOnChange++;
  }

  // Novedades que ya no vienen en el archivo -> cerrarlas
  let closedMissing = 0;
  for (const [key, current] of openByKey) {
    if (incoming.has(key)) continue;
    toClose.push(current.id);
    closedMissing++;
  }

  const closed = closedOnChange + closedMissing;
  let created = 0;
  try {
    for (const group of chunk(toClose, 1000)) {
      if (group.length === 0) continue;
      await prisma.backlog.updateMany({ where: { id: { in: group } }, data: { fechaFin: now } });
    }
    for (const group of chunk(toCreate, 1000)) {
      if (group.length === 0) continue;
      await prisma.backlog.createMany({
        data: group.map((r) => ({ ...r, fechaInicio: now }))
      });
      created += group.length;
      if (input.onProgress) {
        await input.onProgress({ rows: created, success: created, errors: errorCount });
      }
    }
  } catch (err) {
    errorCount++;
    const msg = err instanceof Error ? err.message : "UNKNOWN";
    rowErrors.push(`Error guardando registros de backlog: ${msg}`);
  }

  // Guardar la categoría dentro de la orden (último valor no vacío por OT)
  const categoriaByCode = new Map<string, string>();
  for (const r of matched) {
    if (r.categoria) categoriaByCode.set(r.orderCode, r.categoria);
  }
  for (const [code, categoria] of categoriaByCode) {
    try {
      await prisma.workOrder.updateMany({ where: { code }, data: { categoria } });
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error actualizando categoría de la orden ${code}: ${msg}`);
    }
  }

  // Pausa/Reanudación automática según el responsable (ENEL / OCA)
  const BACKLOG_PAUSE_NOTE = "Pausa automática: responsable ENEL (cargue Backlog)";
  const BACKLOG_RESUME_NOTE = "Reanudación automática: responsable OCA (cargue Backlog)";
  const TERMINAL_STATUSES: WorkOrderStatus[] = ["GESTIONADA", "FACTURADA", "CERRADA"];

  const responsableByCode = new Map<string, string>();
  for (const r of matched) {
    if (r.responsable) responsableByCode.set(r.orderCode, r.responsable);
  }

  let pausedOrders = 0;
  let resumedOrders = 0;
  if (input.userId) {
    for (const [code, responsableRaw] of responsableByCode) {
      const order = orderByCode.get(code);
      if (!order) continue;

      // El cargue de backlog no cambia el estado de las órdenes que ya están
      // Cerrada, Facturada o Gestionada en la aplicación.
      if (TERMINAL_STATUSES.includes(order.status)) continue;

      // Una orden DEVUELTA solo cambia desde el cargue de devoluciones.
      if (order.status === "DEVUELTA") continue;

      const responsable = responsableRaw.trim().toUpperCase();
      try {
        // Una pausa por novedad registrada en el sistema solo se levanta desde el sistema.
        if (
          order.status === "ON_HOLD" &&
          ((await prisma.novedad.count({ where: { workOrderId: order.id, fechaFin: null } })) > 0 ||
            (await prisma.solCdsNuevo.count({ where: { ot: code, fechaFinNovedad: null } })) > 0)
        ) {
          continue;
        }

        if (responsable === "ENEL") {
          if (order.status !== "ON_HOLD") {
            await prisma.workOrderHistory.create({ select: { id: true },
              data: {
                workOrderId: order.id,
                fromStatus: order.status,
                toStatus: "ON_HOLD",
                note: BACKLOG_PAUSE_NOTE,
                changedById: input.userId
              }
            });
            await prisma.workOrder.update({ select: { id: true },
              where: { id: order.id },
              data: { status: "ON_HOLD", lastStatusChangeAt: new Date() }
            });
            pausedOrders++;
          }
        } else if (responsable === "OCA") {
          if (order.status === "ON_HOLD") {
            const prev = await prisma.workOrderHistory.findFirst({
              where: { workOrderId: order.id, toStatus: "ON_HOLD", note: BACKLOG_PAUSE_NOTE },
              orderBy: { changedAt: "desc" },
              select: { fromStatus: true }
            });
            const restore = prev?.fromStatus;
            if (restore && restore !== "ON_HOLD") {
              await prisma.workOrderHistory.create({ select: { id: true },
                data: {
                  workOrderId: order.id,
                  fromStatus: "ON_HOLD",
                  toStatus: restore,
                  note: BACKLOG_RESUME_NOTE,
                  changedById: input.userId
                }
              });
              await prisma.workOrder.update({ select: { id: true },
                where: { id: order.id },
                data: { status: restore, lastStatusChangeAt: new Date() }
              });
              resumedOrders++;
            }
          }
        }
      } catch (err) {
        errorCount++;
        const msg = err instanceof Error ? err.message : "UNKNOWN";
        rowErrors.push(`Error aplicando estado por responsable en la orden ${code}: ${msg}`);
      }
    }

    // Reanudación de las órdenes que el backlog pausó y que YA NO vienen en el archivo:
    // si salen del backlog, vuelven al estado que tenían antes de la pausa.
    // Solo aplica si la última pausa de la orden fue la del backlog y no hay novedades
    // ni solicitudes de CDS nuevos abiertas (esas pausas solo se levantan desde el sistema).
    try {
      const codigosEnArchivo = new Set(codes);
      const pausadasPorBacklog = await prisma.workOrder.findMany({
        where: {
          status: "ON_HOLD",
          history: { some: { toStatus: "ON_HOLD", note: BACKLOG_PAUSE_NOTE } }
        },
        select: { id: true, code: true }
      });

      for (const o of pausadasPorBacklog) {
        if (codigosEnArchivo.has(o.code)) continue;
        try {
          // Última pausa real (cambio de estado hacia ON_HOLD). Se ignoran las filas de historial
          // de otros cargues (baremo, recorrido, devoluciones...) que repiten el estado actual
          // y no traen estado anterior.
          const ultimaPausa = await prisma.workOrderHistory.findFirst({
            where: { workOrderId: o.id, toStatus: "ON_HOLD", fromStatus: { not: null } },
            orderBy: { changedAt: "desc" },
            select: { note: true, fromStatus: true }
          });
          if (!ultimaPausa || ultimaPausa.note !== BACKLOG_PAUSE_NOTE) continue;

          const restore = ultimaPausa.fromStatus;
          if (!restore || restore === "ON_HOLD" || restore === "DEVUELTA") continue;

          const [novedadesAbiertas, solicitudesAbiertas] = await Promise.all([
            prisma.novedad.count({ where: { workOrderId: o.id, fechaFin: null } }),
            prisma.solCdsNuevo.count({ where: { ot: o.code, fechaFinNovedad: null } })
          ]);
          if (novedadesAbiertas > 0 || solicitudesAbiertas > 0) continue;

          await prisma.workOrderHistory.create({ select: { id: true },
            data: {
              workOrderId: o.id,
              fromStatus: "ON_HOLD",
              toStatus: restore,
              note: "Reanudación automática: la orden ya no viene en el cargue Backlog",
              changedById: input.userId
            }
          });
          await prisma.workOrder.update({ select: { id: true },
            where: { id: o.id },
            data: { status: restore, lastStatusChangeAt: new Date() }
          });
          resumedOrders++;
        } catch (err) {
          errorCount++;
          const msg = err instanceof Error ? err.message : "UNKNOWN";
          rowErrors.push(`Error reanudando la orden ${o.code} que ya no viene en el backlog: ${msg}`);
        }
      }
    } catch (err) {
      errorCount++;
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      rowErrors.push(`Error buscando órdenes pausadas por backlog: ${msg}`);
    }
  }

  return {
    message: `Backlog: ${created} novedades registradas${closed > 0 ? `, ${closed} cerradas` : ""}.${omitted > 0 ? ` ${omitted} omitidos (OT sin orden).` : ""}${pausedOrders > 0 ? ` ${pausedOrders} pausadas (ENEL).` : ""}${resumedOrders > 0 ? ` ${resumedOrders} reanudadas (OCA).` : ""}`,
    count: created,
    created,
    closed,
    omitted,
    updatedOrders: categoriaByCode.size,
    pausedOrders,
    resumedOrders,
    errors: errorCount,
    errorDetails: rowErrors
  };
}

async function runJob(jobId: string) {
  const claimed = await claimJob(jobId);
  if (!claimed) return;

  const job = await getJobForProcess(jobId);
  if (!job) return;

  try {
    const bytes = Buffer.from(job.fileBytes);
    // Protección: nunca procesar un cargue sin archivo (p. ej. un cargue por lotes).
    // Con "eliminar órdenes faltantes" un archivo vacío borraría todas las órdenes.
    if (bytes.length === 0) throw new Error("El cargue no tiene archivo para procesar.");
    const ext = path.extname((job.fileName ?? "").trim().toLowerCase());

    if (job.type === "ACTUALIZACION") {
      const result =
        ext === ".csv"
          ? await processActualizacionCsvFile({
              fileBytes: bytes,
              userId: job.createdById,
              cleanupMissing: job.cleanupMissing,
              onProgress: (p) => updateJobProgress(jobId, p)
            })
          : await processActualizacion({
              data: await loadRowsFromBytes({ fileName: job.fileName, type: job.type, bytes }),
              userId: job.createdById,
              cleanupMissing: job.cleanupMissing
            });

      await finishJob(jobId, { ok: true, result });
      return;
    }

    const data = await loadRowsFromBytes({ fileName: job.fileName, type: job.type, bytes });

    const result =
      job.type === "DEVOLUCIONES"
        ? await processDevolucionesJob({ data, userId: job.createdById, onProgress: (p) => updateJobProgress(jobId, p) })
        : job.type === "CALENDARIO"
          ? await processCalendarioJob({ data, onProgress: (p) => updateJobProgress(jobId, p) })
          : job.type === "ACTIVIDADES_BAREMO"
            ? await processActividadesBaremoJob({
                data,
                userId: job.createdById,
                onProgress: (p) => updateJobProgress(jobId, p)
              })
            : job.type === "RECORRIDO_INCREMENTOS"
              ? await processRecorridoIncrementosJob({
                  data,
                  userId: job.createdById,
                  onProgress: (p) => updateJobProgress(jobId, p)
                })
              : job.type === "LEVANTAMIENTO"
                ? await processLevantamientoJob({
                    data,
                    userId: job.createdById,
                    onProgress: (p) => updateJobProgress(jobId, p)
                  })
              : job.type === "ENTREGA_LEVANTAMIENTO"
                ? await processEntregaLevantamientoJob({
                    data,
                    userId: job.createdById,
                    onProgress: (p) => updateJobProgress(jobId, p)
                  })
              : job.type === "MODELO_CATEGORIA_MB"
                ? await processModeloCategoriaMbJob({ data, onProgress: (p) => updateJobProgress(jobId, p) })
              : job.type === "CIRCUITOS_SUBESTACIONES"
                ? await processCircuitosSubestacionesJob({ data, onProgress: (p) => updateJobProgress(jobId, p) })
              : job.type === "UNIDADES_TERRITORIALES"
                ? await processUnidadesTerritorialesJob({ data, onProgress: (p) => updateJobProgress(jobId, p) })
              : job.type === "COMPONENTES_AT"
                ? await processComponentesAtJob({ data, onProgress: (p) => updateJobProgress(jobId, p) })
              : job.type === "BACKLOG"
                ? await processBacklogJob({
                    data,
                    userId: job.createdById,
                    onProgress: (p) => updateJobProgress(jobId, p)
                  })
              : (() => {
                  throw new Error("UNSUPPORTED_JOB_TYPE");
                })();

    await finishJob(jobId, { ok: true, result });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "UNKNOWN";
    await finishJob(jobId, { ok: false, error: msg });
  }
}

carguesRouter.get("/jobs/:id", requireAuth, requirePermission("CARGUES"), async (req: Request, res: Response) => {
  const id = req.params.id as string;
  const job = await getJobForRead(id);
  if (!job) {
    res.status(404).json({ error: "JOB_NOT_FOUND" });
    return;
  }
  if (req.auth?.role !== "ADMIN" && job.createdById !== req.auth?.sub) {
    res.status(403).json({ error: "FORBIDDEN" });
    return;
  }

  if (job.status === CargueJobStatus.QUEUED) {
    setImmediate(() => {
      runJob(id).catch(() => {
      });
    });
  } else if (job.status === CargueJobStatus.RUNNING && !esCargueLotes(job)) {
    // Los cargues por lotes no se reanudan aquí: los maneja el navegador lote a lote.
    const updatedAt = new Date(job.updatedAt).getTime();
    if (!Number.isNaN(updatedAt) && Date.now() - updatedAt > 5 * 60 * 1000) {
      await prisma.cargueJob.updateMany({
        where: { id, status: CargueJobStatus.RUNNING },
        data: { status: CargueJobStatus.QUEUED, startedAt: null }
      });
      setImmediate(() => {
        runJob(id).catch(() => {
        });
      });
    }
  }

  res.json(job);
});

carguesRouter.post(
  "/upload",
  requireAuth,
  requirePermission("CARGUES"),
  (req: Request, res: Response, next: NextFunction) => {
    upload.single("file")(req, res, mantenerRuta((err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof multer.MulterError) {
        const details =
          err.code === "LIMIT_FILE_SIZE"
            ? "El archivo excede el tamaño máximo permitido (100MB)."
            : err.message;
        writeLog(`ERROR: MulterError ${err.code} - ${details}`);
        res.status(413).json({ error: "UPLOAD_ERROR", details });
        return;
      }
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      writeLog(`ERROR: UploadError - ${msg}`);
      res.status(500).json({ error: "UPLOAD_ERROR", details: msg });
    }));
  },
  async (req: Request, res: Response) => {
  let filePath: string | null = null;
  try {
    if (!req.file) {
      writeLog("ERROR: No se subió archivo");
      res.status(400).json({ error: "NO_FILE_UPLOADED" });
      return;
    }

    const { type } = req.body;
    const fileName = req.file.originalname;
    filePath = req.file.path;
    let data: Record<string, unknown>[] = [];

    writeLog(`INFO: Procesando ${fileName} (${type})`);

    const sizeBytes = typeof req.file.size === "number" ? req.file.size : 0;
    const sizeMb = Math.round((sizeBytes / (1024 * 1024)) * 10) / 10;
    const maxMb = type === "ACTIVIDADES_BAREMO" ? 100 : 50;
    if (sizeMb > maxMb) {
      writeLog(`ERROR: Archivo demasiado grande (${sizeMb}MB) para tipo ${type}. Máximo ${maxMb}MB.`);
      res.status(413).json({ error: "UPLOAD_ERROR", details: `El archivo excede el tamaño máximo permitido (${maxMb}MB) para este cargue.` });
      return;
    }
    const cleanupMissing = isTruthy((req.body as Record<string, unknown>)?.cleanupMissing, false);

    const asyncTypes = new Set([
      "ACTUALIZACION",
      "DEVOLUCIONES",
      "CALENDARIO",
      "ACTIVIDADES_BAREMO",
      "RECORRIDO_INCREMENTOS",
      "LEVANTAMIENTO",
      "ENTREGA_LEVANTAMIENTO",
      "MODELO_CATEGORIA_MB",
      "CIRCUITOS_SUBESTACIONES",
      "UNIDADES_TERRITORIALES",
      "COMPONENTES_AT",
      "BACKLOG"
    ]);
    if (asyncTypes.has(type) && isTruthy((req.body as Record<string, unknown>)?.async, true)) {
      const bytes = fs.readFileSync(filePath);
      const normalizedFileName = String(fileName ?? "").trim();
      const created = await createJob({
        userId: req.auth!.sub,
        type,
        fileName: normalizedFileName,
        fileMime: req.file.mimetype,
        fileSize: req.file.size,
        fileBytes: bytes,
        cleanupMissing
      });
      res.status(202).json({ jobId: created.id });

      setImmediate(() => {
        runJob(created.id).catch((err) => {
          void err;
        });
      });

      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        void err;
      }

      filePath = null;
      return;
    }

    data = await loadRowsFromFile({ filePath, fileName, type });

    if (type === "ACTUALIZACION") {
      const payload = await processActualizacion({ data, userId: req.auth!.sub, cleanupMissing });
      res.json(payload);
    } else if (type === "DEVOLUCIONES") {
      const userId = req.auth!.sub;
      let deletedCount = 0;
      let updatedCount = 0;
      let ignoredCount = 0;
      let liberadasCount = 0;
      // La liberación solo aplica si el archivo trae la columna "Estado secundario".
      const fileHasEstadoCol = data.some((r: Record<string, unknown>) =>
        Object.keys(r).some((k) => {
          const n = k.trim().toLowerCase();
          return n === "estado secundario" || n === "estado secundarios";
        })
      );
      const rowErrors: string[] = [];

      writeLog(`INFO: Procesando archivo de Devoluciones: ${data.length} filas`);

      // DEVOLUCIONES (descuento por días)
      // - Solo procesa órdenes > 3.000.000
      // - Si el archivo indica "Estado secundario = DEVUELTA", marca la orden como DEVUELTA (y registra historial si aplica)
      // - Si existen Fecha Devolución y Fecha Respuesta:
      //   - inicioDev = Inicio(Fecha Devolución) desde el calendario
      //   - finRes = Fin(Fecha Respuesta) desde el calendario
      //   - Si la hora de la respuesta es > 17:00: finRes += 1 (equivalente a pasar al siguiente día del calendario)
      //   - Regla: la fila solo se procesa si Fecha Devolución >= Fecha Asignación (mismo día vale); si no, o si no hay asignación u orden, se omite completa
      //   - Se de-duplica por (fechaInicio, fechaFin) para no duplicar descuentos
      //
      // Nota: usamos Inicio para la fecha de devolución y Fin para la fecha de respuesta por definición del calendario (columnas Inicio/Fin).
      const calendar = await prisma.calendar.findMany();
      const calendarInicioMap = new Map<string, number>();
      const calendarFinMap = new Map<string, number>();
      const finNumberToDate = new Map<number, string>();
      calendar.forEach(c => {
        const key = calendarKey(c.date);
        calendarInicioMap.set(key, c.dayNumber);
        const finNum = c.dayNumberFin ?? c.dayNumber;
        calendarFinMap.set(key, finNum);
        finNumberToDate.set(finNum, key);
      });

      for (let i = 0; i < data.length; i++) {
        const row = data[i];
        try {
          const getVal = (name: string) => {
            const key = Object.keys(row).find(k => k.trim().toLowerCase() === name.toLowerCase());
            return key ? row[key] : undefined;
          };

          const code = (getVal("Orden Trabajo") || getVal("Orden de trabajo") || getVal("Orden"))?.toString().trim();
          const estadoSecundario = (getVal("Estado secundario") || getVal("Estado secundarios"))?.toString().trim().toUpperCase();

          if (!code) continue;

          // Regla: Solo procesar órdenes > 3.000.000
          const orderNum = parseInt(code.replace(/\D/g, ""));
          if (isNaN(orderNum) || orderNum <= 3000000) {
            writeLog(`INFO: Omitiendo fila de devolución para Orden ${code} por ser <= 3000000`);
            continue;
          }

          // Liberación: si el archivo trae la columna de estado secundario y esta orden viene vacía,
          // una orden DEVUELTA vuelve a EN_EJECUCION. Es la única forma de sacarla de DEVUELTA.
          if (fileHasEstadoCol && !estadoSecundario) {
            const devuelta = await prisma.workOrder.findUnique({
              where: { code },
              select: { id: true, status: true }
            });
            if (devuelta && devuelta.status === "DEVUELTA") {
              await prisma.workOrder.update({ select: { id: true },
                where: { id: devuelta.id },
                data: { status: "EN_EJECUCION", estadoSecundario: null, lastStatusChangeAt: new Date() }
              });
              await prisma.workOrderHistory.create({ select: { id: true },
                data: {
                  workOrderId: devuelta.id,
                  fromStatus: "DEVUELTA",
                  toStatus: "EN_EJECUCION",
                  note: "Orden liberada de DEVUELTA: el cargue de devoluciones la trae sin estado secundario",
                  changedById: userId
                }
              });
              liberadasCount++;
            }
          }

          // Regla de devoluciones: la fila solo se procesa si la orden existe, tiene fecha de
          // asignación y la Fecha Devolución es igual o posterior (mismo día vale) a la asignación.
          // Si no se cumple, se omite por completo: no cambia estado, no guarda historial
          // y no calcula días de descuento.
          const ordenPrevia = await prisma.workOrder.findUnique({
            where: { code },
            select: { assignedAt: true }
          });
          if (!ordenPrevia || !ordenPrevia.assignedAt) {
            ignoredCount++;
            continue;
          }
          const fechaDevPrevia = pickBestDateByMap(
            getVal("Fecha Devolución") || getVal("Fecha Devolucion"),
            calendarInicioMap
          );
          if (!fechaDevPrevia || bogotaDateKey(fechaDevPrevia) < bogotaDateKey(ordenPrevia.assignedAt)) {
            writeLog(`INFO: Omitiendo fila de devolución para Orden ${code}: sin fecha de asignación o devolución anterior a la asignación`);
            ignoredCount++;
            continue;
          }

          // Marcar como "DEVUELTA" si el archivo lo indica
          if (estadoSecundario === "DEVUELTA") {
            // Regla: una orden CERRADA, GESTIONADA o FACTURADA no puede quedar en estado DEVUELTA.
            const finalStatuses: WorkOrderStatus[] = ["CERRADA", "GESTIONADA", "FACTURADA"];
            const existingOrder = await prisma.workOrder.findUnique({
              where: { code },
              select: { id: true, status: true }
            });
            if (existingOrder && finalStatuses.includes(existingOrder.status)) {
              writeLog(`INFO: Orden ${code} no se marca DEVUELTA porque está en estado ${existingOrder.status}`);
              ignoredCount++;
            } else if (
              existingOrder &&
              (existingOrder.status === "ON_HOLD" ||
                (await prisma.novedad.count({ where: { workOrderId: existingOrder.id, fechaFin: null } })) > 0)
            ) {
              writeLog(`INFO: Orden ${code} no se marca DEVUELTA porque tiene una pausa/novedad registrada en el sistema`);
              ignoredCount++;
            } else {
              const now = new Date();
              const order = await prisma.workOrder.upsert({
                where: { code },
                update: {
                  status: "DEVUELTA",
                  estadoSecundario: "DEVUELTA",
                  updatedAt: now
                },
                create: {
                  code,
                  title: `Orden ${code}`,
                  description: "",
                  status: "DEVUELTA",
                  estadoSecundario: "DEVUELTA",
                  createdById: userId,
                  lastStatusChangeAt: now
                }
              });

              // Solo crear historial si no estaba ya en estado DEVUELTA
              const lastHistory = await prisma.workOrderHistory.findFirst({
                where: { workOrderId: order.id },
                orderBy: { changedAt: "desc" }
              });

              if (!lastHistory || lastHistory.toStatus !== "DEVUELTA") {
                await prisma.workOrderHistory.create({ select: { id: true },
                  data: {
                    workOrderId: order.id,
                    fromStatus: existingOrder?.status,
                    toStatus: "DEVUELTA",
                    note: "Orden marcada como DEVUELTA desde el cargue de devoluciones",
                    changedById: userId
                  }
                });
                writeLog(`INFO: Orden ${code} marcada como DEVUELTA (nuevo registro de historial)`);
              } else {
                writeLog(`INFO: Orden ${code} ya estaba marcada como DEVUELTA, omitiendo duplicado en historial`);
              }

              deletedCount++;
            }
          }

          // Continuar con el análisis de fechas para el descuento (incluso si está devuelta)
          const fechaDevolucionVal = getVal("Fecha Devolución") || getVal("Fecha Devolucion");
          const fechaRespuestaVal = getVal("Fecha Respuesta");

          if (fechaDevolucionVal && fechaRespuestaVal) {
            const parseDate = (val: unknown) => {
              if (val instanceof Date) return val;
              if (val === null || val === undefined) return null;
              const str = String(val).trim();
              if (!str) return null;
              const dmy = parseDmyText(str);
              if (dmy) return dmy;
              const d = new Date(str);
              if (!isNaN(d.getTime())) return d;
              const parts = str.split(/[/\s:]/);
              if (parts.length >= 3) {
                const day = parseInt(parts[0]);
                const month = parseInt(parts[1]) - 1;
                const year = parseInt(parts[2]);
                return new Date(year, month, day);
              }
              return null;
            };

            const dDev = parseDate(fechaDevolucionVal);
            const dRes = parseDate(fechaRespuestaVal);

            if (dDev && dRes) {
              const normalize = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString();
              const inicioDev = calendarInicioMap.get(normalize(dDev));
              let finRes = calendarFinMap.get(normalize(dRes));

              const isAfter1700 =
                dRes.getHours() > 17 ||
                (dRes.getHours() === 17 &&
                  (dRes.getMinutes() > 0 || dRes.getSeconds() > 0 || dRes.getMilliseconds() > 0));

              let fechaFinEfectiva = new Date(dRes);
              if (finRes !== undefined && isAfter1700) {
                finRes = finRes + 1;
                const effectiveDayIso = finNumberToDate.get(finRes);
                if (effectiveDayIso) {
                  const effectiveDay = new Date(effectiveDayIso);
                  effectiveDay.setHours(dRes.getHours(), dRes.getMinutes(), dRes.getSeconds(), dRes.getMilliseconds());
                  fechaFinEfectiva = effectiveDay;
                }
              }
              const fechaFinEfectivaIso = fechaFinEfectiva.toISOString();

              if (inicioDev !== undefined && finRes !== undefined) {
                const order = await prisma.workOrder.findUnique({ where: { code } });
                
                if (order) {
                  // La validación de fecha de asignación ya se hizo al inicio de la fila.
                  const diff = finRes - inicioDev;
                  if (diff <= 0) {
                    ignoredCount++;
                    continue;
                  }

                  const finDayPrefix = fechaFinEfectivaIso.slice(0, 10);

                  const existingDiscount = await prisma.workOrderHistory.findFirst({
                    where: {
                      workOrderId: order.id,
                      note: { contains: "Descuento por devolución" },
                      fechaInicio: dDev.toISOString(),
                      fechaFin: { startsWith: finDayPrefix }
                    }
                  });

                  if (existingDiscount) {
                    const nextNote = `Descuento por devolución: ${diff} días${isAfter1700 ? " (+1 por respuesta > 17:00)" : ""} (Fecha Devolución: ${dDev.toLocaleString()} - Fecha Respuesta: ${dRes.toLocaleString()})`;
                    if (existingDiscount.fechaFin !== fechaFinEfectivaIso || existingDiscount.note !== nextNote) {
                      await prisma.workOrderHistory.update({ select: { id: true },
                        where: { id: existingDiscount.id },
                        data: { fechaFin: fechaFinEfectivaIso, note: nextNote }
                      });
                    }
                    writeLog(`INFO: Omitiendo descuento duplicado para Orden ${code} (Fechas: ${dDev.toLocaleDateString()} - ${dRes.toLocaleDateString()})`);
                    ignoredCount++;
                    continue;
                  }

                  if (diff > 0) {
                    await prisma.workOrder.update({ select: { id: true },
                      where: { id: order.id },
                      data: {
                        diasDescuento: { increment: diff }
                      }
                    });

                    await prisma.workOrderHistory.create({ select: { id: true },
                      data: {
                        workOrderId: order.id,
                        toStatus: order.status,
                        fechaInicio: dDev.toISOString(),
                        fechaFin: fechaFinEfectivaIso,
                        note: `Descuento por devolución: ${diff} días${isAfter1700 ? " (+1 por respuesta > 17:00)" : ""} (Fecha Devolución: ${dDev.toLocaleString()} - Fecha Respuesta: ${dRes.toLocaleString()})`,
                        changedById: userId
                      }
                    });

                    updatedCount++;
                    writeLog(`INFO: Orden ${code} descontados ${diff} días`);
                  } else {
                    ignoredCount++;
                  }
                } else {
                  ignoredCount++;
                }
              } else {
                ignoredCount++;
              }
            } else {
              ignoredCount++;
            }
          } else {
            ignoredCount++;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "UNKNOWN";
          rowErrors.push(`Error en fila ${i+1}: ${msg}`);
          writeLog(`ERROR: ${msg}`);
        }
      }

      writeLog(`INFO: Finalizado Devoluciones. Eliminadas: ${deletedCount}, Actualizadas: ${updatedCount}, Ignoradas: ${ignoredCount}`);
      res.json({ 
        message: `Proceso de Devoluciones finalizado. ${deletedCount} eliminadas, ${updatedCount} actualizadas, ${liberadasCount} liberadas.`,
        count: updatedCount,
        deleted: deletedCount,
        errors: rowErrors.length,
        errorDetails: rowErrors
      });
    } else if (type === "CALENDARIO") {
      let successCount = 0;
      let errorCount = 0;
      const rowErrors: string[] = [];

      writeLog(`INFO: Procesando archivo de Calendario: ${data.length} filas`);

      // CALENDARIO
      // - "Inicio" representa el número de día para cálculos que parten desde una fecha (ej. assignedAt, Fecha Devolución, FECHA_INICIO)
      // - "Fin" representa el número de día para cálculos que terminan en una fecha (ej. gestionAt, Fecha Respuesta, FECHA_FIN)
      // - dayNumberFin se guarda en DB como optional y si no existe se usa el mismo valor de Inicio (fallback)
      // - Se limpia y se vuelve a cargar completamente en cada cargue
      // Limpiar calendario actual
      await prisma.calendar.deleteMany({});

      for (let i = 0; i < data.length; i++) {
        const row = data[i];
        try {
          const fechaVal =
            getRowVal(row, "fecha") ??
            getRowVal(row, "Fecha") ??
            (() => {
              const v = Object.values(row).find((x) => {
                const s = String(x ?? "").trim();
                if (!s) return false;
                return /^(\d{4})-(\d{2})-(\d{2})/.test(s) || /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.test(s);
              });
              return v;
            })();

          let inicioVal = getRowVal(row, "Incio") ?? getRowVal(row, "Inicio");
          let finVal = getRowVal(row, "Fin");
          if (inicioVal === undefined && finVal === undefined) {
            const picked = pickCalendarNumbersFromRow(row);
            inicioVal = picked.inicio ?? undefined;
            finVal = picked.fin ?? undefined;
          }

          const hasInicio = !(inicioVal === undefined || inicioVal === null || inicioVal === "");
          const hasFin = !(finVal === undefined || finVal === null || finVal === "");
          if (!fechaVal || (!hasInicio && !hasFin)) continue;

          let date: Date | null = null;
          if (fechaVal instanceof Date) {
            const key = bogotaDateKey(fechaVal);
            const [y, m, d] = key.split("-").map((v) => parseInt(v, 10));
            date = makeBogotaDate(y, m, d, 0, 0, 0);
          } else {
            const candidates = parseFlexibleDateCandidates(fechaVal);
            const picked = candidates[0] ?? null;
            if (picked) {
              const key = bogotaDateKey(picked);
              const [y, m, d] = key.split("-").map((v) => parseInt(v, 10));
              date = makeBogotaDate(y, m, d, 0, 0, 0);
            }
          }

          if (!date || isNaN(date.getTime())) {
            rowErrors.push(`Fila ${i+1}: Fecha inválida ${fechaVal}`);
            errorCount++;
            continue;
          }

          const normalizedKey = bogotaDateKey(date);
          const [ny, nm, nd] = normalizedKey.split("-").map((v) => parseInt(v, 10));
          const normalizedDate = makeBogotaDate(ny, nm, nd, 0, 0, 0);

          const parsedInicio = hasInicio ? parseIntLoose(inicioVal) : NaN;
          const parsedFin = hasFin ? parseIntLoose(finVal) : NaN;
          const dayNumber = Number.isFinite(parsedInicio) ? parsedInicio : parsedFin;
          const dayNumberFin = Number.isFinite(parsedFin) ? parsedFin : null;
          if (isNaN(dayNumber)) {
            rowErrors.push(`Fila ${i+1}: Inicio/Fin no es número (Inicio=${inicioVal ?? ""}, Fin=${finVal ?? ""})`);
            errorCount++;
            continue;
          }

          await prisma.calendar.upsert({ select: { id: true },
            where: { date: normalizedDate },
            update: { dayNumber, dayNumberFin },
            create: { date: normalizedDate, dayNumber, dayNumberFin }
          });
          successCount++;
        } catch (err) {
          errorCount++;
          const msg = err instanceof Error ? err.message : "UNKNOWN";
          rowErrors.push(`Error en fila ${i+1}: ${msg}`);
        }
      }

      writeLog(`INFO: Finalizado Calendario. Éxitos: ${successCount}, Errores: ${errorCount}`);
      res.json({ 
        message: `Calendario actualizado: ${successCount} registros.`,
        count: successCount,
        errors: errorCount,
        errorDetails: rowErrors
      });
    } else if (type === "ACTIVIDADES_BAREMO") {
      let successCount = 0;
      let errorCount = 0;
      const rowErrors: string[] = [];

      writeLog(`INFO: Procesando archivo de Actividades Baremo: ${data.length} filas`);

      const normalizeHeader = (value: string) =>
        value
          .trim()
          .toLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/\s+/g, " ");

      const getVal = (row: Record<string, unknown>, name: string) => {
        const target = normalizeHeader(name);
        const key = Object.keys(row).find((k) => normalizeHeader(k) === target);
        return key ? row[key] : undefined;
      };

      const parseNumber = (val: unknown) => {
        if (val === null || val === undefined) return null;
        if (typeof val === "number") return Number.isFinite(val) ? val : null;
        const str = String(val).trim();
        if (!str) return null;
        const normalized = str.replace(/\./g, "").replace(",", ".").replace(/[^\d.-]/g, "");
        const n = parseFloat(normalized);
        return Number.isFinite(n) ? n : null;
      };

      const parseDate = (val: unknown) => {
        if (val instanceof Date) return val;
        if (val === null || val === undefined) return null;
        const str = String(val).trim();
        if (!str) return null;
        const dmy = parseDmyText(str);
        if (dmy) return dmy;
        const d = new Date(str);
        if (!Number.isNaN(d.getTime())) return d;
        const parts = str.split(/[/\s:]/);
        if (parts.length >= 3) {
          const day = parseInt(parts[0]);
          const month = parseInt(parts[1]) - 1;
          const year = parseInt(parts[2]);
          const hours = parts.length >= 4 ? parseInt(parts[3]) : 0;
          const minutes = parts.length >= 5 ? parseInt(parts[4]) : 0;
          const seconds = parts.length >= 6 ? parseInt(parts[5]) : 0;
          return new Date(year, month, day, hours, minutes, seconds);
        }
        return null;
      };

      const stableStringify = (obj: Record<string, unknown>) => {
        const keys = Object.keys(obj).sort();
        const out: Record<string, unknown> = {};
        for (const k of keys) out[k] = obj[k];
        return JSON.stringify(out);
      };

      let createdCount = 0;
      let updatedCount = 0;
      let unchangedCount = 0;

      const allowedBars = new Set([
        1,2,4,5,6,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,25,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,86,87,88,89,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113
      ]);

      const chunk = <T,>(arr: T[], size: number) => {
        const out: T[][] = [];
        for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
        return out;
      };

      try {
        await prisma.$executeRawUnsafe("PRAGMA busy_timeout = 60000");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "UNKNOWN";
        writeLog(`WARN: No se pudo configurar busy_timeout: ${msg}`);
      }

      const latestByCodigo = new Map<string, {
        codigo: string;
        estado: string | null;
        tipo: string | null;
        origen: string | null;
        fechaSolicitud: Date | null;
        fechaAsignacion: Date | null;
        fechaGestion: Date | null;
        gestor: string | null;
        nivelTension: string | null;
        proyecto: string | null;
        actaFacturacion: string | null;
        nombreIncremento: string | null;
        estadoIncremento: string | null;
        total: number | null;
        totalConIva: number | null;
        totalBarSum: number;
        baremo: Record<string, number>;
      }>();

      for (let i = 0; i < data.length; i++) {
        const row = data[i];
        try {
          const codigo = (
            getVal(row, "Código") ??
            getVal(row, "Codigo") ??
            getVal(row, "CÃ³digo")
          )?.toString().trim();

          if (!codigo) {
            errorCount++;
            rowErrors.push(`Fila ${i + 1}: Falta Código`);
            continue;
          }

          const estado = (getVal(row, "Estado") ?? "").toString().trim() || null;
          const tipo = (getVal(row, "Tipo") ?? "").toString().trim() || null;
          const origen = (getVal(row, "Origen") ?? "").toString().trim() || null;

          const fechaSolicitud = parseDate(getVal(row, "Fecha solicitud"));
          const fechaAsignacion =
            parseDate(getVal(row, "Fecha asignación")) ??
            parseDate(getVal(row, "Fecha asignacion")) ??
            parseDate(getVal(row, "Fecha asignaciÃ³n"));
          const fechaGestion =
            parseDate(getVal(row, "Fecha gestión")) ??
            parseDate(getVal(row, "Fecha gestion")) ??
            parseDate(getVal(row, "Fecha gestiÃ³n"));

          const gestor = (getVal(row, "Gestor") ?? "").toString().trim() || null;
          const nivelTension =
            (getVal(row, "Nivel de tensión") ??
              getVal(row, "Nivel de tension") ??
              getVal(row, "Nivel de tensiÃ³n") ??
              "")?.toString().trim() || null;
          const proyecto = (getVal(row, "Proyecto") ?? "").toString().trim() || null;
          const actaFacturacion =
            (getVal(row, "Acta facturación") ??
              getVal(row, "Acta facturacion") ??
              getVal(row, "Acta facturaciÃ³n") ??
              "")?.toString().trim() || null;
          const nombreIncremento = (getVal(row, "Nombre incremento") ?? "").toString().trim() || null;
          const estadoIncremento = (getVal(row, "Estado incremento") ?? "").toString().trim() || null;
          const total = parseNumber(getVal(row, "Total"));
          const totalConIva =
            parseNumber(getVal(row, "Total con IVA")) ??
            parseNumber(getVal(row, "Total con Iva")) ??
            parseNumber(getVal(row, "Total con IVA "));

          const baremo: Record<string, number> = {};
          let totalBarSum = 0;
          for (const key of Object.keys(row)) {
            const k = normalizeHeader(key);
            const m = /^bar_(\d+)$/.exec(k);
            if (!m) continue;
            const value = parseNumber(row[key]);
            if (value === null) continue;
            const idx = parseInt(m[1], 10);
            if (allowedBars.has(idx)) totalBarSum += value;
            baremo[`bar_${idx}`] = value;
          }

          latestByCodigo.set(codigo, {
            codigo,
            estado,
            tipo,
            origen,
            fechaSolicitud,
            fechaAsignacion,
            fechaGestion,
            gestor,
            nivelTension,
            proyecto,
            actaFacturacion,
            nombreIncremento,
            estadoIncremento,
            total,
            totalConIva,
            totalBarSum,
            baremo
          });
          successCount++;
        } catch (err) {
          errorCount++;
          const msg = err instanceof Error ? err.message : "UNKNOWN";
          rowErrors.push(`Fila ${i + 1}: ${msg}`);
        }
      }

      const codigos = [...latestByCodigo.keys()];
      const existingMap = new Map<string, Prisma.ActividadBaremoGetPayload<{ select: {
        codigo: true;
        estado: true;
        tipo: true;
        origen: true;
        fechaSolicitud: true;
        fechaAsignacion: true;
        fechaGestion: true;
        gestor: true;
        nivelTension: true;
        proyecto: true;
        actaFacturacion: true;
        nombreIncremento: true;
        estadoIncremento: true;
        total: true;
        totalConIva: true;
        totalBarSum: true;
        ansRef: true;
        ansCalc: true;
        baremo: true;
      } }>>();

      for (const group of chunk(codigos, 900)) {
        const found = await prisma.actividadBaremo.findMany({
          where: { codigo: { in: group } },
          select: {
            codigo: true,
            estado: true,
            tipo: true,
            origen: true,
            fechaSolicitud: true,
            fechaAsignacion: true,
            fechaGestion: true,
            gestor: true,
            nivelTension: true,
            proyecto: true,
            actaFacturacion: true,
            nombreIncremento: true,
            estadoIncremento: true,
            total: true,
            totalConIva: true,
            totalBarSum: true,
            ansRef: true,
            ansCalc: true,
            baremo: true
          }
        });
        for (const r of found) existingMap.set(r.codigo, r);
      }

      const ansMap = new Map<string, number>();
      for (const group of chunk(codigos, 900)) {
        const found = await prisma.workOrder.findMany({
          where: { code: { in: group } },
          select: { code: true, ansOportunidad: true }
        });
        for (const r of found) {
          if (r.ansOportunidad != null) ansMap.set(r.code, r.ansOportunidad);
        }
      }

      const creates: Array<Prisma.ActividadBaremoCreateManyInput> = [];
      const updates: Array<{ codigo: string; data: Prisma.ActividadBaremoUpdateInput }> = [];
      const historyRows: Array<Prisma.WorkOrderHistoryCreateManyInput> = [];

      for (const [codigo, row] of latestByCodigo.entries()) {
        const ansRef = ansMap.get(codigo) ?? null;
        const rawAnsCalc = ansRef != null ? (row.totalBarSum < 23 ? 0 : (row.totalBarSum / 23) * ansRef - ansRef) : null;
        const ansCalc = rawAnsCalc == null ? null : Math.floor(rawAnsCalc);

        const newData = {
          codigo,
          estado: row.estado,
          tipo: row.tipo,
          origen: row.origen,
          fechaSolicitud: row.fechaSolicitud,
          fechaAsignacion: row.fechaAsignacion,
          fechaGestion: row.fechaGestion,
          gestor: row.gestor,
          nivelTension: row.nivelTension,
          proyecto: row.proyecto,
          actaFacturacion: row.actaFacturacion,
          nombreIncremento: row.nombreIncremento,
          estadoIncremento: row.estadoIncremento,
          total: row.total,
          totalConIva: row.totalConIva,
          totalBarSum: row.totalBarSum,
          ansRef,
          ansCalc,
          baremo: row.baremo
        };

        const existing = existingMap.get(codigo);
        if (!existing) {
          creates.push(newData);
          createdCount++;
          continue;
        }

        const beforeScalars = {
          estado: existing.estado,
          tipo: existing.tipo,
          origen: existing.origen,
          fechaSolicitud: existing.fechaSolicitud ? existing.fechaSolicitud.toISOString() : null,
          fechaAsignacion: existing.fechaAsignacion ? existing.fechaAsignacion.toISOString() : null,
          fechaGestion: existing.fechaGestion ? existing.fechaGestion.toISOString() : null,
          gestor: existing.gestor,
          nivelTension: existing.nivelTension,
          proyecto: existing.proyecto,
          actaFacturacion: existing.actaFacturacion,
          nombreIncremento: existing.nombreIncremento,
          estadoIncremento: existing.estadoIncremento,
          total: existing.total,
          totalConIva: existing.totalConIva,
          totalBarSum: existing.totalBarSum,
          ansRef: existing.ansRef,
          ansCalc: existing.ansCalc
        };
        const newScalars = {
          estado: newData.estado,
          tipo: newData.tipo,
          origen: newData.origen,
          fechaSolicitud: newData.fechaSolicitud ? newData.fechaSolicitud.toISOString() : null,
          fechaAsignacion: newData.fechaAsignacion ? newData.fechaAsignacion.toISOString() : null,
          fechaGestion: newData.fechaGestion ? newData.fechaGestion.toISOString() : null,
          gestor: newData.gestor,
          nivelTension: newData.nivelTension,
          proyecto: newData.proyecto,
          actaFacturacion: newData.actaFacturacion,
          nombreIncremento: newData.nombreIncremento,
          estadoIncremento: newData.estadoIncremento,
          total: newData.total,
          totalConIva: newData.totalConIva,
          totalBarSum: newData.totalBarSum,
          ansRef: newData.ansRef,
          ansCalc: newData.ansCalc
        };

        const sameScalars = JSON.stringify(beforeScalars) === JSON.stringify(newScalars);
        const sameBaremo =
          stableStringify((existing.baremo as Record<string, unknown>) || {}) ===
          stableStringify(newData.baremo as unknown as Record<string, unknown>);

        if (sameScalars && sameBaremo) {
          unchangedCount++;
          continue;
        }

        updates.push({ codigo, data: newData });
        updatedCount++;
      }

      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const withRetry = async <T,>(fn: () => Promise<T>) => {
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            return await fn();
          } catch (e) {
            lastErr = e;
            const msg = e instanceof Error ? e.message : String(e);
            const retryable =
              msg.toLowerCase().includes("database is locked") ||
              msg.toLowerCase().includes("socket timeout") ||
              msg.toLowerCase().includes("busy") ||
              msg.toLowerCase().includes("too many sql variables");
            if (!retryable || attempt === 2) throw e;
            await sleep(400 * Math.pow(2, attempt));
          }
        }
        throw lastErr;
      };

      const userId = req.auth!.sub;
      const workOrderMap = new Map<string, { id: string; status: WorkOrderStatus }>();
      for (const group of chunk(codigos, 900)) {
        const found = await prisma.workOrder.findMany({
          where: { code: { in: group } },
          select: { id: true, code: true, status: true }
        });
        for (const r of found) workOrderMap.set(r.code, { id: r.id, status: r.status });
      }

      for (const group of chunk(creates, 30)) {
        if (group.length === 0) continue;
        await withRetry(() => prisma.actividadBaremo.createMany({ data: group }));
      }

      for (const group of chunk(updates, 20)) {
        const ops = group.map((u) => prisma.actividadBaremo.update({ where: { codigo: u.codigo }, data: u.data }));
        if (ops.length === 0) continue;
        await withRetry(() => prisma.$transaction(ops));
      }

      for (const [codigo, row] of latestByCodigo.entries()) {
        const existing = existingMap.get(codigo);
        const ansRef = ansMap.get(codigo) ?? null;
        const rawAnsCalc = ansRef != null ? (row.totalBarSum < 23 ? 0 : (row.totalBarSum / 23) * ansRef - ansRef) : null;
        const ansCalc = rawAnsCalc == null ? null : Math.floor(rawAnsCalc);

        const order = workOrderMap.get(codigo);
        if (!order) continue;

        if (!existing) {
          historyRows.push({
            workOrderId: order.id,
            toStatus: order.status,
            note: `Carga Actividades Baremo`,
            noteDetail: `TotalBaremo=${row.totalBarSum}; ANS=${ansRef ?? ""}; Resultado=${ansCalc ?? ""}`,
            changedById: userId
          });
          continue;
        }

        const beforeScalars = {
          estado: existing.estado,
          tipo: existing.tipo,
          origen: existing.origen,
          fechaSolicitud: existing.fechaSolicitud ? existing.fechaSolicitud.toISOString() : null,
          fechaAsignacion: existing.fechaAsignacion ? existing.fechaAsignacion.toISOString() : null,
          fechaGestion: existing.fechaGestion ? existing.fechaGestion.toISOString() : null,
          gestor: existing.gestor,
          nivelTension: existing.nivelTension,
          proyecto: existing.proyecto,
          actaFacturacion: existing.actaFacturacion,
          nombreIncremento: existing.nombreIncremento,
          estadoIncremento: existing.estadoIncremento,
          total: existing.total,
          totalConIva: existing.totalConIva,
          totalBarSum: existing.totalBarSum,
          ansRef: existing.ansRef,
          ansCalc: existing.ansCalc
        };
        const newScalars = {
          estado: row.estado,
          tipo: row.tipo,
          origen: row.origen,
          fechaSolicitud: row.fechaSolicitud ? row.fechaSolicitud.toISOString() : null,
          fechaAsignacion: row.fechaAsignacion ? row.fechaAsignacion.toISOString() : null,
          fechaGestion: row.fechaGestion ? row.fechaGestion.toISOString() : null,
          gestor: row.gestor,
          nivelTension: row.nivelTension,
          proyecto: row.proyecto,
          actaFacturacion: row.actaFacturacion,
          nombreIncremento: row.nombreIncremento,
          estadoIncremento: row.estadoIncremento,
          total: row.total,
          totalConIva: row.totalConIva,
          totalBarSum: row.totalBarSum,
          ansRef,
          ansCalc
        };
        const sameScalars = JSON.stringify(beforeScalars) === JSON.stringify(newScalars);
        const sameBaremo =
          stableStringify((existing.baremo as Record<string, unknown>) || {}) ===
          stableStringify(row.baremo as unknown as Record<string, unknown>);

        if (sameScalars && sameBaremo) continue;

        historyRows.push({
          workOrderId: order.id,
          toStatus: order.status,
          note: `Actualización Actividades Baremo`,
          noteDetail: `Antes: TotalBaremo=${existing.totalBarSum ?? ""}; Resultado=${existing.ansCalc ?? ""} | Después: TotalBaremo=${row.totalBarSum}; Resultado=${ansCalc ?? ""}`,
          changedById: userId
        });
      }

      for (const group of chunk(historyRows, 100)) {
        if (group.length === 0) continue;
        await withRetry(() => prisma.workOrderHistory.createMany({ data: group }));
      }

      writeLog(`INFO: Finalizado Actividades Baremo. Creadas: ${createdCount}, Actualizadas: ${updatedCount}, Sin cambios: ${unchangedCount}, Errores: ${errorCount}`);
      res.json({
        message: `Actividades Baremo: ${createdCount} creadas, ${updatedCount} actualizadas, ${unchangedCount} sin cambios.`,
        count: successCount,
        updated: updatedCount,
        created: createdCount,
        unchanged: unchangedCount,
        errors: errorCount,
        errorDetails: rowErrors
      });
    } else if (type === "LEVANTAMIENTO") {
      const payload = await processLevantamientoJob({ data, userId: req.auth!.sub });
      res.json(payload);
    } else if (type === "ENTREGA_LEVANTAMIENTO") {
      const payload = await processEntregaLevantamientoJob({ data, userId: req.auth!.sub });
      res.json(payload);
    } else if (type === "MODELO_CATEGORIA_MB") {
      const payload = await processModeloCategoriaMbJob({ data });
      res.json(payload);
    } else if (type === "CIRCUITOS_SUBESTACIONES") {
      const payload = await processCircuitosSubestacionesJob({ data });
      res.json(payload);
    } else if (type === "UNIDADES_TERRITORIALES") {
      const payload = await processUnidadesTerritorialesJob({ data });
      res.json(payload);
    } else if (type === "COMPONENTES_AT") {
      const payload = await processComponentesAtJob({ data });
      res.json(payload);
    } else if (type === "RECORRIDO_INCREMENTOS") {
      let successCount = 0;
      let errorCount = 0;
      const rowErrors: string[] = [];

      writeLog(`INFO: Procesando archivo de Recorrido Incrementos: ${data.length} filas`);

      // RECORRIDO INCREMENTOS
      // Objetivo:
      // - Guardar la trazabilidad de incrementos (por OT) en la tabla RecorridoIncremento.
      // - Determinar responsable (OCA/ENEL/OCA-ENEL/NA) por transición de estados.
      // - Calcular diasEnel SOLO cuando responsable = ENEL, usando calendario:
      //   diasEnel = Fin(FECHA_FIN) - Inicio(FECHA_INICIO) + extra
      //   extra = +1 si hora(FECHA_FIN) > 17:00
      //   regla mismo día: si FECHA_INICIO y FECHA_FIN son el mismo día y hora(FECHA_FIN) < 17:00 => 0
      //
      // Nota: la fecha "Fin" se evalúa con el número de día de la columna Fin del calendario (dayNumberFin),
      // y la fecha "Inicio" con el número de día de la columna Inicio (dayNumber).
      const normalizeHeader = (value: string) =>
        value
          .trim()
          .toLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/\s+/g, " ");

      const getVal = (row: Record<string, unknown>, name: string) => {
        const target = normalizeHeader(name);
        const key = Object.keys(row).find((k) => normalizeHeader(k) === target);
        return key ? row[key] : undefined;
      };

      const parseDate = (val: unknown) => {
        if (val instanceof Date) return val;
        if (val === null || val === undefined) return null;
        const str = String(val).trim();
        if (!str) return null;
        const dmy = parseDmyText(str);
        if (dmy) return dmy;
        const d = new Date(str);
        if (!Number.isNaN(d.getTime())) return d;
        const parts = str.split(/[/\s:]/);
        if (parts.length >= 3) {
          const day = parseInt(parts[0]);
          const month = parseInt(parts[1]) - 1;
          const year = parseInt(parts[2]);
          const hours = parts.length >= 4 ? parseInt(parts[3]) : 0;
          const minutes = parts.length >= 5 ? parseInt(parts[4]) : 0;
          const seconds = parts.length >= 6 ? parseInt(parts[5]) : 0;
          return new Date(year, month, day, hours, minutes, seconds);
        }
        return null;
      };

      const parseIntSafe = (val: unknown) => {
        if (val === null || val === undefined) return null;
        if (typeof val === "number") return Number.isFinite(val) ? Math.trunc(val) : null;
        const str = String(val).trim();
        if (!str) return null;
        const normalized = str.replace(/[^\d-]/g, "");
        const n = parseInt(normalized, 10);
        return Number.isFinite(n) ? n : null;
      };

      const parseBool = (val: unknown) => {
        if (val === null || val === undefined) return null;
        if (typeof val === "boolean") return val;
        const s = String(val).trim().toLowerCase();
        if (!s) return null;
        if (["1", "true", "si", "sí", "s", "y", "yes"].includes(s)) return true;
        if (["0", "false", "no", "n"].includes(s)) return false;
        return null;
      };

      const stableStringify = (obj: Record<string, unknown>) => {
        const keys = Object.keys(obj).sort();
        const out: Record<string, unknown> = {};
        for (const k of keys) out[k] = obj[k];
        return JSON.stringify(out);
      };

      const chunk = <T,>(arr: T[], size: number) => {
        const out: T[][] = [];
        for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
        return out;
      };

      try {
        await prisma.$executeRawUnsafe("PRAGMA busy_timeout = 60000");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "UNKNOWN";
        writeLog(`WARN: No se pudo configurar busy_timeout: ${msg}`);
      }

      const calendarRows = await getCalendarRows();
      const calendarInicioMap = new Map<string, number>();
      const calendarFinMap = new Map<string, number>();
      for (const r of calendarRows) {
        const key = calendarKey(new Date(r.date));
        calendarInicioMap.set(key, r.dayNumber);
        calendarFinMap.set(key, r.dayNumberFin ?? r.dayNumber);
      }

      const normalizeTransition = (value: string) =>
        value
          .trim()
          .toUpperCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/\s+/g, " ");

      const responsableMap: Record<string, string> = {
        "DE IGD A INL": "OCA",
        "DE INL A IGD": "OCA",
        "DE INL A PME": "OCA",
        IGD: "OCA",
        DEL: "OCA/ENEL",
        INL: "OCA/ENEL",
        PME: "ENEL",
        "DE ERR A ESE": "ENEL",
        "DE IGD A DEL": "ENEL",
        "DE IGD A ERR": "ENEL",
        "DE IGD A ESE": "ENEL",
        "DE IGD A NOI": "ENEL",
        "DE IGD A PME": "ENEL",
        "DE INL A DEL": "ENEL",
        "DE INL A ERR": "ENEL",
        "DE INL A ESE": "ENEL",
        "DE INL A NOI": "ENEL",
        "DE PME A DEL": "ENEL",
        "DE PME A ERR": "ENEL",
        "DE PME A ESE": "ENEL",
        "DE PME A IGD": "ENEL",
        "DE PME A INL": "ENEL",
        ESE: "ENEL",
        NOI: "ENEL",
        "DE DEL A NOI": "NA",
        "DE ESE A NOI": "NA",
        "DE ESE A PME": "ENEL",
        "0": "NA"
      };

      const computeDias = (inicio: Date, fin: Date) => {
        // Cálculo de días ENEL con calendario (Inicio/Fin):
        // - iNum: Inicio(inicio)
        // - fNum: Fin(fin)
        // - extraDay: +1 si fin > 17:00
        // - si mismo día y fin < 17:00 => 0
        const iKey = bogotaDateKey(inicio);
        const fKey = bogotaDateKey(fin);
        const iNum = calendarInicioMap.get(iKey);
        const fNum = calendarFinMap.get(fKey);
        if (iNum === undefined || fNum === undefined) return null;
        const cutoffMinutes = 17 * 60;
        const finMinutes = bogotaMinutes(fin);
        const extraDay = finMinutes > cutoffMinutes ? 1 : 0;
        const sameDay = iKey === fKey;
        if (sameDay && finMinutes < cutoffMinutes) return 0;
        return Math.max(0, fNum - iNum + extraDay);
      };

      // Se deduplica por llave natural (orderCode + nombreIncremento + fechaInicio) y se conserva
      // el último registro observado por llave (en caso de repetidos en el archivo).
      const latestByKey = new Map<
        string,
        {
          orderCode: string;
          tipo: string | null;
          origen: string | null;
          estOrigenEstLlegada: string | null;
          responsable: string | null;
          nombreIncremento: string;
          csStatus: string | null;
          fechaSolicitud: Date | null;
          fechaAsignacion: Date | null;
          fechaGestion: Date | null;
          estadoAnterior: string | null;
          estadoActual: string | null;
          fechaInicio: Date;
          fechaFin: Date | null;
          cantidadIncrementos: number | null;
          flagFechaFin: boolean | null;
          diasEnel: number | null;
        }
      >();

      for (let i = 0; i < data.length; i++) {
        const row = data[i];
        try {
          const orderCode = (
            getVal(row, "Orden de Trabajo") ??
            getVal(row, "Orden") ??
            getVal(row, "Orden de trabajo")
          )?.toString().trim();

          const nombreIncremento = (getVal(row, "Nombre Incremento") ?? getVal(row, "Nombre incremento"))?.toString().trim();
          const { inicio: fechaInicio, fin: fechaFin } = pickBestDatePairByCalendar(
            getVal(row, "FECHA_INICIO"),
            getVal(row, "FECHA_FIN"),
            calendarInicioMap,
            calendarFinMap
          );

          if (!orderCode) {
            errorCount++;
            rowErrors.push(`Fila ${i + 1}: Falta Orden de Trabajo`);
            continue;
          }
          if (!nombreIncremento) {
            errorCount++;
            rowErrors.push(`Fila ${i + 1}: Falta Nombre Incremento (${orderCode})`);
            continue;
          }
          if (!fechaInicio) {
            errorCount++;
            rowErrors.push(`Fila ${i + 1}: Falta FECHA_INICIO (${orderCode})`);
            continue;
          }

          const tipo = (getVal(row, "Tipo") ?? "").toString().trim() || null;
          const origen = (getVal(row, "Origen") ?? "").toString().trim() || null;
          const csStatus = (getVal(row, "CS_STATUS") ?? "").toString().trim() || null;
          const fechaSolicitud = parseDate(getVal(row, "Fecha solicitud"));
          const fechaAsignacion =
            parseDate(getVal(row, "Fecha asignación")) ??
            parseDate(getVal(row, "Fecha asignacion")) ??
            parseDate(getVal(row, "Fecha asignaciÃ³n"));
          const fechaGestion =
            parseDate(getVal(row, "Fecha gestión")) ??
            parseDate(getVal(row, "Fecha gestion")) ??
            parseDate(getVal(row, "Fecha gestiÃ³n"));
          const estadoAnterior = (getVal(row, "ESTADO_ANTERIOR") ?? "").toString().trim() || null;
          const estadoActual = (getVal(row, "ESTADO_ACTUAL") ?? "").toString().trim() || null;
          const cantidadIncrementos = parseIntSafe(getVal(row, "Cantidad Incrementos"));
          const flagFechaFin = parseBool(getVal(row, "FLAG_FECHA_FIN"));

          const rawTrans = (getVal(row, "Est_origen_Est_llegada") ?? getVal(row, "Est_origen_Est_llegada " ) ?? "").toString().trim();
          const derivedTrans =
            rawTrans ||
            (estadoAnterior && estadoActual
              ? `de ${estadoAnterior} a ${estadoActual}`
              : estadoActual || estadoAnterior || "0");
          const estOrigenEstLlegada = derivedTrans ? normalizeTransition(derivedTrans) : null;
          const responsable = estOrigenEstLlegada ? responsableMap[estOrigenEstLlegada] ?? "NA" : null;
          const computedDiasEnel = responsable === "ENEL" && fechaFin ? computeDias(fechaInicio, fechaFin) : null;
          const diasEnel = computedDiasEnel;

          const key = `${orderCode}||${nombreIncremento}||${fechaInicio.toISOString()}`;
          latestByKey.set(key, {
            orderCode,
            tipo,
            origen,
            estOrigenEstLlegada,
            responsable,
            nombreIncremento,
            csStatus,
            fechaSolicitud,
            fechaAsignacion,
            fechaGestion,
            estadoAnterior,
            estadoActual,
            fechaInicio,
            fechaFin,
            cantidadIncrementos,
            flagFechaFin,
            diasEnel
          });
          successCount++;
        } catch (err) {
          errorCount++;
          const msg = err instanceof Error ? err.message : "UNKNOWN";
          rowErrors.push(`Fila ${i + 1}: ${msg}`);
        }
      }

      const codes = [...new Set([...latestByKey.values()].map((v) => v.orderCode))];
      const existingRows = codes.length
        ? await prisma.recorridoIncremento.findMany({
            where: { orderCode: { in: codes } },
            select: {
              orderCode: true,
              tipo: true,
              origen: true,
              estOrigenEstLlegada: true,
              responsable: true,
              nombreIncremento: true,
              csStatus: true,
              fechaSolicitud: true,
              fechaAsignacion: true,
              fechaGestion: true,
              estadoAnterior: true,
              estadoActual: true,
              fechaInicio: true,
              fechaFin: true,
              cantidadIncrementos: true,
              flagFechaFin: true,
              diasEnel: true
            }
          })
        : [];

      const existingMap = new Map<string, (typeof existingRows)[number]>();
      for (const r of existingRows) {
        const key = `${r.orderCode}||${r.nombreIncremento}||${r.fechaInicio.toISOString()}`;
        existingMap.set(key, r);
      }

      const existingEnelSumByOrder = new Map<string, number>();
      const existingEnelByOrderAndInc = new Map<string, Map<string, { sum: number; count: number }>>();
      for (const r of existingRows) {
        if (r.responsable !== "ENEL") continue;
        if (r.diasEnel == null) continue;
        const incMap = existingEnelByOrderAndInc.get(r.orderCode) ?? new Map<string, { sum: number; count: number }>();
        const curr = incMap.get(r.nombreIncremento) ?? { sum: 0, count: 0 };
        incMap.set(r.nombreIncremento, { sum: curr.sum + r.diasEnel, count: curr.count + 1 });
        existingEnelByOrderAndInc.set(r.orderCode, incMap);
      }
      for (const [code, incMap] of existingEnelByOrderAndInc.entries()) {
        let total = 0;
        for (const val of incMap.values()) {
          total += val.sum === 0 && val.count > 0 ? 1 : val.sum;
        }
        existingEnelSumByOrder.set(code, total);
      }

      let createdCount = 0;
      let updatedCount = 0;
      let unchangedCount = 0;

      const creates: Array<Prisma.RecorridoIncrementoCreateManyInput> = [];
      const updates: Array<{ key: { orderCode: string; nombreIncremento: string; fechaInicio: Date }; data: Prisma.RecorridoIncrementoUpdateInput }> = [];

      for (const [key, row] of latestByKey.entries()) {
        const existing = existingMap.get(key);
        const newData = {
          orderCode: row.orderCode,
          tipo: row.tipo,
          origen: row.origen,
          estOrigenEstLlegada: row.estOrigenEstLlegada,
          responsable: row.responsable,
          nombreIncremento: row.nombreIncremento,
          csStatus: row.csStatus,
          fechaSolicitud: row.fechaSolicitud,
          fechaAsignacion: row.fechaAsignacion,
          fechaGestion: row.fechaGestion,
          estadoAnterior: row.estadoAnterior,
          estadoActual: row.estadoActual,
          fechaInicio: row.fechaInicio,
          fechaFin: row.fechaFin,
          cantidadIncrementos: row.cantidadIncrementos,
          flagFechaFin: row.flagFechaFin,
          diasEnel: row.diasEnel
        };

        if (!existing) {
          creates.push(newData);
          createdCount++;
          continue;
        }

        const before = {
          tipo: existing.tipo,
          origen: existing.origen,
          estOrigenEstLlegada: existing.estOrigenEstLlegada,
          responsable: existing.responsable,
          csStatus: existing.csStatus,
          fechaSolicitud: existing.fechaSolicitud ? existing.fechaSolicitud.toISOString() : null,
          fechaAsignacion: existing.fechaAsignacion ? existing.fechaAsignacion.toISOString() : null,
          fechaGestion: existing.fechaGestion ? existing.fechaGestion.toISOString() : null,
          estadoAnterior: existing.estadoAnterior,
          estadoActual: existing.estadoActual,
          fechaFin: existing.fechaFin ? existing.fechaFin.toISOString() : null,
          cantidadIncrementos: existing.cantidadIncrementos,
          flagFechaFin: existing.flagFechaFin,
          diasEnel: existing.diasEnel
        };
        const after = {
          tipo: newData.tipo,
          origen: newData.origen,
          estOrigenEstLlegada: newData.estOrigenEstLlegada,
          responsable: newData.responsable,
          csStatus: newData.csStatus,
          fechaSolicitud: newData.fechaSolicitud ? newData.fechaSolicitud.toISOString() : null,
          fechaAsignacion: newData.fechaAsignacion ? newData.fechaAsignacion.toISOString() : null,
          fechaGestion: newData.fechaGestion ? newData.fechaGestion.toISOString() : null,
          estadoAnterior: newData.estadoAnterior,
          estadoActual: newData.estadoActual,
          fechaFin: newData.fechaFin ? newData.fechaFin.toISOString() : null,
          cantidadIncrementos: newData.cantidadIncrementos,
          flagFechaFin: newData.flagFechaFin,
          diasEnel: newData.diasEnel
        };

        if (stableStringify(before) === stableStringify(after)) {
          unchangedCount++;
          continue;
        }

        updates.push({
          key: { orderCode: row.orderCode, nombreIncremento: row.nombreIncremento, fechaInicio: row.fechaInicio },
          data: newData
        });
        updatedCount++;
      }

      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const withRetry = async <T,>(fn: () => Promise<T>) => {
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            return await fn();
          } catch (e) {
            lastErr = e;
            const msg = e instanceof Error ? e.message : String(e);
            const retryable =
              msg.toLowerCase().includes("database is locked") ||
              msg.toLowerCase().includes("socket timeout") ||
              msg.toLowerCase().includes("busy") ||
              msg.toLowerCase().includes("too many sql variables");
            if (!retryable || attempt === 2) throw e;
            await sleep(400 * Math.pow(2, attempt));
          }
        }
        throw lastErr;
      };

      for (const group of chunk(creates, 50)) {
        if (group.length === 0) continue;
        await withRetry(() => prisma.recorridoIncremento.createMany({ data: group }));
      }

      for (const group of chunk(updates, 20)) {
        if (group.length === 0) continue;
        const ops = group.map((u) =>
          prisma.recorridoIncremento.update({
            where: {
              orderCode_nombreIncremento_fechaInicio: {
                orderCode: u.key.orderCode,
                nombreIncremento: u.key.nombreIncremento,
                fechaInicio: u.key.fechaInicio
              }
            },
            data: u.data
          })
        );
        await withRetry(() => prisma.$transaction(ops));
      }

      // Después de persistir el recorrido, se recalcula el acumulado ENEL por OT.
      // Este valor es el que se muestra en Órdenes como "R. Incrementos" y además se suma al "D. Descuento".
      const newGroups = codes.length
        ? await prisma.recorridoIncremento.groupBy({
            by: ["orderCode", "nombreIncremento"],
            where: { orderCode: { in: codes }, responsable: "ENEL", diasEnel: { not: null } },
            _max: { diasEnel: true, fechaFin: true },
            _count: { diasEnel: true },
            _min: { fechaInicio: true }
          })
        : [];

      const newEnelSumByOrder = new Map<string, number>();
      const enelWindowByOrder = new Map<string, { fechaInicio: string | null; fechaFin: string | null }>();
      for (const g of newGroups) {
        const max = g._max.diasEnel ?? 0;
        const count = g._count.diasEnel ?? 0;
        const finalSum = max === 0 && count > 0 ? 1 : max;
        newEnelSumByOrder.set(g.orderCode, (newEnelSumByOrder.get(g.orderCode) ?? 0) + finalSum);
        const inicio = g._min.fechaInicio ? new Date(g._min.fechaInicio).toISOString() : null;
        const fin = g._max.fechaFin ? new Date(g._max.fechaFin).toISOString() : null;
        const curr = enelWindowByOrder.get(g.orderCode) ?? { fechaInicio: null, fechaFin: null };
        const nextInicio =
          inicio && (!curr.fechaInicio || new Date(inicio).getTime() < new Date(curr.fechaInicio).getTime())
            ? inicio
            : curr.fechaInicio;
        const nextFin =
          fin && (!curr.fechaFin || new Date(fin).getTime() > new Date(curr.fechaFin).getTime()) ? fin : curr.fechaFin;
        enelWindowByOrder.set(g.orderCode, { fechaInicio: nextInicio, fechaFin: nextFin });
      }

      if (codes.length > 0) {
        const userId = req.auth!.sub;
        const orders = await prisma.workOrder.findMany({
          where: { code: { in: codes } },
          select: { id: true, code: true, status: true }
        });
        const orderIdMap = new Map(orders.map((o) => [o.code, o]));

        const existingHistory = await prisma.workOrderHistory.findMany({
          where: { workOrderId: { in: orders.map((o) => o.id) }, note: "Recorrido Incrementos (ENEL)" },
          orderBy: { changedAt: "desc" },
          select: { id: true, workOrderId: true }
        });
        const latestHistoryByWorkOrderId = new Map<string, string>();
        for (const h of existingHistory) {
          if (!latestHistoryByWorkOrderId.has(h.workOrderId)) latestHistoryByWorkOrderId.set(h.workOrderId, h.id);
        }

        const creates: Array<Prisma.WorkOrderHistoryCreateManyInput> = [];
        const updates: Array<{ id: string; data: Prisma.WorkOrderHistoryUpdateInput }> = [];

        for (const orderCode of codes) {
          const o = orderIdMap.get(orderCode);
          if (!o) continue;
          const window = enelWindowByOrder.get(orderCode);
          if (!window?.fechaInicio || !window?.fechaFin) continue;

          const before = existingEnelSumByOrder.get(orderCode) ?? 0;
          const after = newEnelSumByOrder.get(orderCode) ?? 0;
          const noteDetail = `DiasENEL=${after}; Antes=${before}`;

          const existingId = latestHistoryByWorkOrderId.get(o.id);
          if (existingId) {
            updates.push({
              id: existingId,
              data: {
                toStatus: o.status,
                noteDetail,
                fechaInicio: window.fechaInicio,
                fechaFin: window.fechaFin,
                changedBy: { connect: { id: userId } }
              }
            });
          } else {
            creates.push({
              workOrderId: o.id,
              toStatus: o.status,
              note: "Recorrido Incrementos (ENEL)",
              noteDetail,
              fechaInicio: window.fechaInicio,
              fechaFin: window.fechaFin,
              changedById: userId
            });
          }
        }

        for (const group of chunk(creates, 200)) {
          if (group.length === 0) continue;
          await withRetry(() => prisma.workOrderHistory.createMany({ data: group }));
        }
        for (const group of chunk(updates, 50)) {
          if (group.length === 0) continue;
          await withRetry(() =>
            prisma.$transaction(group.map((u) => prisma.workOrderHistory.update({ where: { id: u.id }, data: u.data })))
          );
        }
      }

      writeLog(
        `INFO: Finalizado Recorrido Incrementos. Creadas: ${createdCount}, Actualizadas: ${updatedCount}, Sin cambios: ${unchangedCount}, Errores: ${errorCount}`
      );
      res.json({
        message: `Recorrido Incrementos: ${createdCount} creadas, ${updatedCount} actualizadas, ${unchangedCount} sin cambios.`,
        count: successCount,
        updated: updatedCount,
        created: createdCount,
        unchanged: unchangedCount,
        errors: errorCount,
        errorDetails: rowErrors
      });
    } else {
      res.json({ message: `Tipo de cargue desconocido: ${type}`, count: 0 });
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "UNKNOWN";
    const stack = error instanceof Error ? error.stack : null;
    writeLog(`CRITICAL: ${msg}${stack ? `\n${stack}` : ""}`);
    res.status(500).json({ error: "INTERNAL_ERROR", details: msg });
  } finally {
    if (filePath) {
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        void err;
      }
    }
  }
  }
);

// =====================================================================================
// CARGUE POR LOTES (archivos grandes sin que se caiga Render ni se llene la base)
// -------------------------------------------------------------------------------------
// El navegador lee el archivo completo y lo envía en partes pequeñas ("lotes"), cada una
// con el mismo encabezado del archivo original. El servidor procesa cada lote con EXACTAMENTE
// los mismos procesos de siempre (processActualizacion, processDevolucionesJob, ...).
// Reglas para que el resultado sea igual al de subir el archivo completo:
//   - El navegador pone todas las filas de una misma orden en el mismo lote.
//   - Los lotes se procesan en orden, uno a la vez.
//   - En Actualización, la limpieza de órdenes que no vienen en el archivo se hace UNA vez,
//     al cerrar, con la lista completa de órdenes y solo si todos los lotes terminaron bien.
//   - Reenviar un lote ya procesado (reintento) no lo vuelve a procesar.
// El archivo nunca se guarda completo en la base de datos (ahorra espacio y egress).
// =====================================================================================

function esCargueLotes(job: { result?: unknown }) {
  const r = job.result as { modo?: unknown } | null | undefined;
  return !!r && typeof r === "object" && r.modo === "lotes";
}

const LOTE_TYPES = new Set(["ACTUALIZACION", "DEVOLUCIONES", "ACTIVIDADES_BAREMO", "RECORRIDO_INCREMENTOS"]);
const LOTE_MAX_ERRORES = 1000;
const LOTE_SUM_KEYS = ["count", "skipped", "updated", "created", "unchanged", "deleted", "ignored", "errors"] as const;

type LoteEstado = {
  modo: "lotes";
  totalLotes: number;
  totalFilas: number;
  lotes: Record<string, { filas: number; errores: number }>;
  totales: Record<string, number>;
  errorDetails: string[];
};

const uploadLote = multer({ storage, limits: { fileSize: 25 * 1024 * 1024 } });

function multerLote(field: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    uploadLote.single(field)(req, res, mantenerRuta((err: unknown) => {
      if (!err) {
        next();
        return;
      }
      const details = err instanceof Error ? err.message : "UNKNOWN";
      res.status(err instanceof multer.MulterError ? 413 : 500).json({ error: "UPLOAD_ERROR", details });
    }));
  };
}

function leerYBorrar(filePath: string | undefined) {
  if (!filePath) return null;
  try {
    return fs.readFileSync(filePath);
  } finally {
    try {
      fs.unlinkSync(filePath);
    } catch (err) {
      void err;
    }
  }
}

async function cargarLoteJob(jobId: string, userId: string) {
  const job = await prisma.cargueJob.findUnique({
    where: { id: jobId },
    select: { id: true, type: true, status: true, createdById: true, cleanupMissing: true, fileName: true, result: true }
  });
  if (!job || job.createdById !== userId) return null;
  const estado = job.result as unknown as LoteEstado | null;
  if (!estado || estado.modo !== "lotes") return null;
  return { job, estado };
}

carguesRouter.post("/lotes/iniciar", requireAuth, requirePermission("CARGUES"), async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const type = String(body.type ?? "");
  const totalLotes = Number(body.totalLotes);
  const totalFilas = Number(body.totalFilas);
  if (!LOTE_TYPES.has(type) || !Number.isInteger(totalLotes) || totalLotes < 1 || !Number.isFinite(totalFilas)) {
    res.status(400).json({ error: "INVALID_BODY", details: "Tipo de cargue o cantidad de lotes inválida." });
    return;
  }
  const estado: LoteEstado = { modo: "lotes", totalLotes, totalFilas, lotes: {}, totales: {}, errorDetails: [] };
  const job = await prisma.cargueJob.create({
    data: {
      createdById: req.auth!.sub,
      type,
      fileName: String(body.fileName ?? "archivo").slice(0, 250),
      fileMime: null,
      fileSize: Number.isFinite(Number(body.fileSize)) ? Number(body.fileSize) : null,
      fileBytes: new Uint8Array(),
      cleanupMissing: type === "ACTUALIZACION" && isTruthy(body.cleanupMissing, false),
      status: CargueJobStatus.RUNNING,
      startedAt: new Date(),
      result: estado as unknown as Prisma.InputJsonValue
    },
    select: { id: true }
  });
  writeLog(`INFO: Cargue por lotes iniciado ${job.id} (${type}, ${totalLotes} lotes, ${totalFilas} filas)`);
  res.status(201).json({ jobId: job.id });
});

carguesRouter.post(
  "/lotes/:jobId/lote",
  requireAuth,
  requirePermission("CARGUES"),
  multerLote("file"),
  async (req: Request, res: Response) => {
    const bytes = leerYBorrar(req.file?.path);
    const indice = Number((req.body as Record<string, unknown>)?.indice);
    const loaded = await cargarLoteJob(String(req.params.jobId), req.auth!.sub);
    if (!loaded) {
      res.status(404).json({ error: "NOT_FOUND", details: "No se encontró el cargue por lotes." });
      return;
    }
    const { job, estado } = loaded;
    if (job.status !== CargueJobStatus.RUNNING) {
      res.status(409).json({ error: "JOB_CLOSED", details: "Este cargue ya fue cerrado." });
      return;
    }
    if (!bytes || !Number.isInteger(indice) || indice < 0 || indice >= estado.totalLotes) {
      res.status(400).json({ error: "INVALID_BODY", details: "Lote inválido." });
      return;
    }
    // Reintento de un lote que ya se procesó: no se repite.
    const previo = estado.lotes[String(indice)];
    if (previo) {
      res.json({ ok: true, repetido: true, ...previo });
      return;
    }

    const fileName = req.file?.originalname || job.fileName;
    const ext = path.extname(fileName.trim().toLowerCase());
    const userId = job.createdById;
    let result: Record<string, unknown>;
    try {
      if (job.type === "ACTUALIZACION") {
        // La limpieza de órdenes faltantes NUNCA se hace por lote: se hace al cerrar.
        result =
          ext === ".csv"
            ? await processActualizacionCsvFile({ fileBytes: bytes, userId, cleanupMissing: false })
            : await processActualizacion({
                data: await loadRowsFromBytes({ fileName, type: job.type, bytes }),
                userId,
                cleanupMissing: false
              });
      } else {
        const data = await loadRowsFromBytes({ fileName, type: job.type, bytes });
        result =
          job.type === "DEVOLUCIONES"
            ? await processDevolucionesJob({ data, userId })
            : job.type === "ACTIVIDADES_BAREMO"
              ? await processActividadesBaremoJob({ data, userId })
              : await processRecorridoIncrementosJob({ data, userId });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "UNKNOWN";
      writeLog(`ERROR: Cargue por lotes ${job.id}, lote ${indice + 1}: ${msg}`);
      res.status(500).json({ error: "LOTE_ERROR", details: msg });
      return;
    }

    // Acumular totales y errores del lote.
    const filas = typeof result.count === "number" ? result.count : 0;
    const errores = typeof result.errors === "number" ? result.errors : 0;
    for (const k of LOTE_SUM_KEYS) {
      const v = result[k];
      if (typeof v === "number") estado.totales[k] = (estado.totales[k] ?? 0) + v;
    }
    const detalles = Array.isArray(result.errorDetails) ? (result.errorDetails as unknown[]) : [];
    for (const d of detalles) {
      if (estado.errorDetails.length >= LOTE_MAX_ERRORES) break;
      estado.errorDetails.push(`Lote ${indice + 1}: ${String(d)}`);
    }
    estado.lotes[String(indice)] = { filas, errores };
    const hechos = Object.keys(estado.lotes).length;
    await prisma.cargueJob.update({ select: { id: true },
      where: { id: job.id },
      data: {
        result: estado as unknown as Prisma.InputJsonValue,
        progressRows: hechos,
        progressSuccess: estado.totales.count ?? 0,
        progressErrors: estado.totales.errors ?? 0
      }
    });
    res.json({ ok: true, filas, errores, hechos, totalLotes: estado.totalLotes });
  }
);

carguesRouter.post(
  "/lotes/:jobId/cerrar",
  requireAuth,
  requirePermission("CARGUES"),
  multerLote("codigos"),
  async (req: Request, res: Response) => {
    const codigosBytes = leerYBorrar(req.file?.path);
    const loaded = await cargarLoteJob(String(req.params.jobId), req.auth!.sub);
    if (!loaded) {
      res.status(404).json({ error: "NOT_FOUND", details: "No se encontró el cargue por lotes." });
      return;
    }
    const { job, estado } = loaded;
    if (job.status !== CargueJobStatus.RUNNING) {
      res.status(409).json({ error: "JOB_CLOSED", details: "Este cargue ya fue cerrado." });
      return;
    }
    const hechos = Object.keys(estado.lotes).length;
    if (hechos < estado.totalLotes) {
      res.status(409).json({
        error: "LOTES_PENDIENTES",
        details: `Faltan ${estado.totalLotes - hechos} lotes por procesar. No se cierra el cargue.`
      });
      return;
    }

    const t = estado.totales;
    let eliminadas: number | null = null;
    if (job.type === "ACTUALIZACION" && job.cleanupMissing) {
      // Lista completa de órdenes del archivo (una por línea), enviada por el navegador.
      const codigos = (codigosBytes ? codigosBytes.toString("utf8") : "")
        .split(/\r?\n/)
        .map((c) => c.trim())
        .filter(Boolean);
      if (codigos.length === 0) {
        res.status(400).json({ error: "SIN_CODIGOS", details: "No llegó la lista de órdenes del archivo; no se eliminó nada." });
        return;
      }
      const r = await prisma.workOrder.deleteMany({
        where: { code: { notIn: [...new Set(codigos)] }, status: { not: "DEVUELTA" } }
      });
      eliminadas = r.count;
      writeLog(`INFO: Cargue por lotes ${job.id}: eliminadas ${r.count} órdenes que no estaban en el archivo`);
    }

    const n = (k: string) => t[k] ?? 0;
    const message =
      job.type === "ACTUALIZACION"
        ? `Procesados: ${n("count")} actualizados, ${n("skipped")} sin cambios, ${n("errors")} errores` +
          (eliminadas !== null ? `. Eliminadas ${eliminadas} órdenes que no venían en el archivo` : "")
        : job.type === "DEVOLUCIONES"
          ? `Proceso de Devoluciones finalizado. ${n("deleted")} eliminadas, ${n("count")} actualizadas, ${n("ignored")} omitidas.`
          : job.type === "ACTIVIDADES_BAREMO"
            ? `Actividades Baremo: ${n("created")} creadas, ${n("updated")} actualizadas, ${n("unchanged")} sin cambios.`
            : `Recorrido Incrementos: ${n("created")} creadas, ${n("updated")} actualizadas, ${n("unchanged")} sin cambios.`;

    const result = {
      message: `${message} (${estado.totalLotes} lotes, ${estado.totalFilas} filas)`,
      ...t,
      eliminadas,
      errors: n("errors"),
      errorDetails: estado.errorDetails,
      lotes: estado.totalLotes
    };
    await finishJob(job.id, { ok: true, result });
    writeLog(`INFO: Cargue por lotes ${job.id} cerrado. ${message}`);
    res.json(result);
  }
);
