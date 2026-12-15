import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import type { NextFunction, Request, RequestHandler, Response } from "express";

// Medición del egress de Supabase: cuántas consultas, filas y bytes (aprox.) trae cada ruta de la API.
// Se acumula en memoria y se guarda cada 10 minutos en la tabla "EgressStat" (una fila por día y ruta).
// Cada ruta tiene una fila con sus "requests" y, debajo, una fila por operación ("ruta › tabla.operación").
// Para verlo, en Supabase > SQL Editor:
//   select day, route, requests, queries, rows, pg_size_pretty(bytes) as datos
//   from "EgressStat" where day >= current_date - 7 order by bytes desc limit 30;

type Ctx = { route: string; skipBump?: boolean };
type Acc = { requests: number; queries: number; rows: number; bytes: number };

const als = new AsyncLocalStorage<Ctx>();
const pending = new Map<string, Acc>(); // clave: "YYYY-MM-DD|ruta"
const FLUSH_MS = 10 * 60_000;

export function currentCtx() {
  return als.getStore();
}

// Ejecuta fn sin que sus escrituras cuenten como "cambio de datos" (p. ej. guardar estas estadísticas).
export function runWithoutBump<T>(fn: () => Promise<T>) {
  return als.run({ route: "egress-stats", skipBump: true }, fn);
}

function hoyBogota() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date());
}

function acc(route: string) {
  const key = `${hoyBogota()}|${route}`;
  let a = pending.get(key);
  if (!a) {
    a = { requests: 0, queries: 0, rows: 0, bytes: 0 };
    pending.set(key, a);
  }
  return a;
}

// Ruta "genérica": los ids y números se reemplazan por :id para agrupar (GET /work-orders/:id).
export function routeLabel(method: string, path: string) {
  if (path.startsWith("/uploads/")) return `${method} /uploads`;
  const parts = path
    .split("/")
    .filter(Boolean)
    .slice(0, 4)
    .map((p) => (/^\d+$/.test(p) || /^[a-z0-9]{20,}$/i.test(p) || /^[0-9a-f-]{32,}$/i.test(p) ? ":id" : p));
  return `${method} /${parts.join("/")}`;
}

// Las subidas de archivo (multer) pierden el contexto de la ruta al terminar de recibir el archivo.
// Envolver el middleware de subida con conRuta() lo conserva, para que la medición sepa de qué ruta viene.
export function conRuta(mw: RequestHandler): RequestHandler {
  return (req, res, next) => mw(req, res, AsyncResource.bind(next));
}

// Igual que conRuta, para un callback suelto (p. ej. upload.single(...)(req, res, callback)).
export function mantenerRuta<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  return AsyncResource.bind(fn);
}

export function egressMiddleware(req: Request, _res: Response, next: NextFunction) {
  const route = routeLabel(req.method, req.path);
  acc(route).requests++;
  als.run({ route }, () => next());
}

// Tamaño aproximado del resultado de una consulta (se mide una muestra para no gastar CPU).
function estimateBytes(result: unknown): { rows: number; bytes: number } {
  try {
    if (Array.isArray(result)) {
      const n = result.length;
      if (!n) return { rows: 0, bytes: 2 };
      const sample = result.length <= 20 ? result : [result[0], result[Math.floor(n / 2)], result[n - 1], ...result.slice(1, 18)];
      const avg = JSON.stringify(sample, (_k, v) => (typeof v === "bigint" ? Number(v) : v)).length / sample.length;
      return { rows: n, bytes: Math.round(avg * n) };
    }
    if (result === null || result === undefined) return { rows: 0, bytes: 4 };
    if (typeof result === "object") {
      return { rows: 1, bytes: JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? Number(v) : v)).length };
    }
    return { rows: 1, bytes: String(result).length };
  } catch {
    return { rows: 0, bytes: 0 };
  }
}

export function recordQuery(result: unknown, model?: string, operation?: string) {
  const ctx = als.getStore();
  if (ctx?.skipBump) return;
  const { rows, bytes } = estimateBytes(result);
  const route = ctx?.route ?? "sin-ruta (arranque o tareas)";
  const a = acc(`${route} › ${model ?? "sql"}.${operation ?? "?"}`);
  a.queries++;
  a.rows += rows;
  a.bytes += bytes;
}

type RawExec = (query: string, ...values: unknown[]) => Promise<unknown>;
let execRaw: RawExec | null = null;

export async function ensureEgressTable(exec: RawExec) {
  execRaw = exec;
  await runWithoutBump(() =>
    exec(`CREATE TABLE IF NOT EXISTS "EgressStat" (
      "day" date NOT NULL,
      "route" text NOT NULL,
      "requests" bigint NOT NULL DEFAULT 0,
      "queries" bigint NOT NULL DEFAULT 0,
      "rows" bigint NOT NULL DEFAULT 0,
      "bytes" bigint NOT NULL DEFAULT 0,
      PRIMARY KEY ("day", "route")
    )`)
  );
}

export async function flushEgressStats() {
  if (!execRaw || !pending.size) return;
  const entries = [...pending.entries()];
  pending.clear();
  const exec = execRaw;
  await runWithoutBump(async () => {
    for (const [key, a] of entries) {
      const [day, route] = [key.slice(0, 10), key.slice(11)];
      try {
        await exec(
          `INSERT INTO "EgressStat" ("day","route","requests","queries","rows","bytes")
           VALUES ($1::date, $2, $3, $4, $5, $6)
           ON CONFLICT ("day","route") DO UPDATE SET
             "requests" = "EgressStat"."requests" + EXCLUDED."requests",
             "queries" = "EgressStat"."queries" + EXCLUDED."queries",
             "rows" = "EgressStat"."rows" + EXCLUDED."rows",
             "bytes" = "EgressStat"."bytes" + EXCLUDED."bytes"`,
          day,
          route,
          a.requests,
          a.queries,
          a.rows,
          a.bytes
        );
      } catch (err) {
        console.warn(`WARN egress-stats: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
}

export function startEgressFlush() {
  const t = setInterval(() => void flushEgressStats(), FLUSH_MS);
  t.unref();
  // Render apaga el servidor gratuito tras inactividad: guardar antes de salir.
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => {
      void flushEgressStats().finally(() => process.exit(0));
    });
  }
}
