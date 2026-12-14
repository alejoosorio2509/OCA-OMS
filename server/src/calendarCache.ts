import { prisma } from "./prisma.js";
import { getDataVersion } from "./dataVersion.js";

// El calendario casi nunca cambia (solo al cargar uno nuevo), pero se usaba en cada listado,
// detalle, exporte y cargue. Se guarda en memoria y se relee solo si hubo cambios en la base.

export type CalendarRow = { date: Date; dayNumber: number; dayNumberFin: number | null };

const TTL_MS = 60 * 60_000;
let cache: { rows: CalendarRow[]; version: number; at: number } | null = null;
let inflight: Promise<CalendarRow[]> | null = null;

export async function getCalendarRows(): Promise<CalendarRow[]> {
  const version = getDataVersion();
  if (cache && cache.version === version && Date.now() - cache.at < TTL_MS) return cache.rows;
  if (inflight) return inflight;
  const p: Promise<CalendarRow[]> = prisma.calendar
    .findMany({ select: { date: true, dayNumber: true, dayNumberFin: true } })
    .then((rows: CalendarRow[]) => {
      cache = { rows, version, at: Date.now() };
      return rows;
    })
    .finally(() => {
      inflight = null;
    });
  inflight = p;
  return p;
}
