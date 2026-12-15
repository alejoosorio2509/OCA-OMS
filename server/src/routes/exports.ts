import { Router } from "express";
import { z } from "zod";
import { prisma } from "../prisma.js";
import { getCalendarRows } from "../calendarCache.js";
import { requireAuth, requirePermission } from "../auth.js";
import { informeExclusionHandler } from "./informeExclusion.js";
import type { Prisma, WorkOrderStatus } from "@prisma/client";

export const exportsRouter = Router();

const dateRangeSchema = z.object({
  dateStart: z.string().optional(),
  dateEnd: z.string().optional()
});

const statusSchema = z.enum([
  "DRAFT",
  "CREATED",
  "ASSIGNED",
  "IN_PROGRESS",
  "ON_HOLD",
  "COMPLETED",
  "CANCELLED",
  "EXCLUDED",
  "FACTURADA",
  "GESTIONADA",
  "CERRADA",
  "ASIGNADA",
  "EN_EJECUCION",
  "DEVUELTA"
]);

function toDateStart(value: string) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function toDateEnd(value: string) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

function csvEscape(value: unknown) {
  if (value === null || value === undefined) return "";
  const s = String(value);
  if (s.includes('"') || s.includes(",") || s.includes("\n") || s.includes("\r")) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function toCsv(headers: string[], rows: unknown[][]) {
  const lines = [headers.map(csvEscape).join(",")];
  for (const row of rows) lines.push(row.map(csvEscape).join(","));
  return `\ufeff${lines.join("\n")}\n`;
}

function pipeEscape(value: unknown) {
  if (value === null || value === undefined) return "";
  return String(value).replaceAll("|", " ").replaceAll("\r", " ").replaceAll("\n", " ").trim();
}

function pipeEscapeKeepBars(value: unknown) {
  if (value === null || value === undefined) return "";
  return String(value).replaceAll("\r", " ").replaceAll("\n", " ").trim();
}

function beforeFirstSlash(value: string) {
  const idx = value.indexOf("/");
  return (idx >= 0 ? value.slice(0, idx) : value).trim();
}

function afterFirstSlashBeforeParen(value: string) {
  const idx = value.indexOf("/");
  const after = (idx >= 0 ? value.slice(idx + 1) : value).trim();
  const p = after.indexOf("(");
  return (p >= 0 ? after.slice(0, p) : after).trim();
}

function normalizeNumericText(value: string) {
  const v = value.trim();
  const sep = v.includes(",") ? "," : v.includes(".") ? "." : null;
  if (!sep) return v;
  const [aRaw, bRaw = ""] = v.split(sep);
  const a = aRaw.trim();
  const b = bRaw.trim().replace(/[^0-9]+/g, "");
  const bTrim = b.replace(/0+$/g, "");
  if (!bTrim) return a;
  return `${a}${sep}${bTrim}`;
}

function estadoVariants(input: string) {
  const v = input.trim();
  if (!v) return [];
  const map: Record<string, string[]> = {
    ASIGNADA: ["ASIGNADA", "Asignada"],
    EN_EJECUCION: ["EN_EJECUCION", "EN EJECUCION", "EN-EJECUCION", "En Ejecución", "En Ejecucion", "EN EJECUCIÓN", "EN-EJECUCIÓN"],
    PAUSADA: ["PAUSADA", "Pausada"],
    GESTIONADA: ["GESTIONADA", "Gestionada"],
    FACTURADA: ["FACTURADA", "Facturada"],
    CERRADA: ["CERRADA", "Cerrada"],
    DEVUELTA: ["DEVUELTA", "Devuelta"],
    EXCLUIDA: ["EXCLUIDA", "Excluida"]
  };
  return map[v] ?? [v];
}

function nthParenContent(value: string, n: number) {
  const matches = Array.from(value.matchAll(/\(([^)]*)\)/g));
  const hit = matches[n - 1]?.[1];
  return (hit ?? "").trim();
}

function lastParenContent(value: string) {
  const matches = Array.from(value.matchAll(/\(([^)]*)\)/g));
  const hit = matches.length ? matches[matches.length - 1]?.[1] : undefined;
  return (hit ?? "").trim();
}

function parseFloatFlexible(value: string) {
  const v = value.trim().replaceAll(" ", "");
  const normalized = v.includes(",") && !v.includes(".") ? v.replaceAll(",", ".") : v.replaceAll(",", "");
  const n = Number.parseFloat(normalized);
  return Number.isFinite(n) ? n : null;
}

function latLonToUtm(latDeg: number, lonDeg: number) {
  const a = 6378137.0;
  const f = 1 / 298.257223563;
  const k0 = 0.9996;
  const eccSquared = 2 * f - f * f;
  const eccPrimeSquared = eccSquared / (1 - eccSquared);

  const latRad = (latDeg * Math.PI) / 180;
  const lonRad = (lonDeg * Math.PI) / 180;
  const zoneNumber = Math.floor((lonDeg + 180) / 6) + 1;
  const lonOrigin = (zoneNumber - 1) * 6 - 180 + 3;
  const lonOriginRad = (lonOrigin * Math.PI) / 180;

  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const tanLat = Math.tan(latRad);

  const N = a / Math.sqrt(1 - eccSquared * sinLat * sinLat);
  const T = tanLat * tanLat;
  const C = eccPrimeSquared * cosLat * cosLat;
  const A = cosLat * (lonRad - lonOriginRad);

  const M =
    a *
    ((1 -
      eccSquared / 4 -
      (3 * eccSquared * eccSquared) / 64 -
      (5 * eccSquared * eccSquared * eccSquared) / 256) *
      latRad -
      ((3 * eccSquared) / 8 +
        (3 * eccSquared * eccSquared) / 32 +
        (45 * eccSquared * eccSquared * eccSquared) / 1024) *
        Math.sin(2 * latRad) +
      ((15 * eccSquared * eccSquared) / 256 + (45 * eccSquared * eccSquared * eccSquared) / 1024) *
        Math.sin(4 * latRad) -
      ((35 * eccSquared * eccSquared * eccSquared) / 3072) * Math.sin(6 * latRad));

  let easting =
    k0 *
      N *
      (A +
        ((1 - T + C) * A * A * A) / 6 +
        ((5 - 18 * T + T * T + 72 * C - 58 * eccPrimeSquared) * A * A * A * A * A) / 120) +
    500000.0;

  let northing =
    k0 *
    (M +
      N *
        tanLat *
        ((A * A) / 2 +
          ((5 - T + 9 * C + 4 * C * C) * A * A * A * A) / 24 +
          ((61 - 58 * T + T * T + 600 * C - 330 * eccPrimeSquared) * A * A * A * A * A * A) / 720));

  if (latDeg < 0) northing += 10000000.0;

  easting = Math.round(easting);
  northing = Math.round(northing);
  return { easting, northing, zoneNumber };
}

function normalizeDateStr(date: Date) {
  return date.toISOString().slice(0, 10);
}

function formatDateDDMMYYYY(date: Date) {
  const [y, m, d] = normalizeDateStr(date).split("-");
  return `${d}/${m}/${y}`;
}

function formatYmdToDmy(value: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return value.trim();
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function calendarKey(date: Date) {
  return date.toISOString().slice(0, 10);
}

function buildCalendarMaps(calendar: { date: Date; dayNumber: number; dayNumberFin: number | null }[]) {
  const inicioMap = new Map<string, number>();
  const finMap = new Map<string, number>();
  const finNumberToDate = new Map<number, string>();
  let maxFinNumber: number | undefined;
  for (const c of calendar) {
    const key = calendarKey(c.date);
    inicioMap.set(key, c.dayNumber);
    const finNum = c.dayNumberFin ?? c.dayNumber;
    finMap.set(key, finNum);
    finNumberToDate.set(finNum, key);
    if (maxFinNumber === undefined || finNum > maxFinNumber) maxFinNumber = finNum;
  }
  return { inicioMap, finMap, finNumberToDate, maxFinNumber };
}

function computeDerived(input: {
  assignedAt: Date | null;
  gestionAt: Date | null;
  ansOportunidad: number | null;
  diasDescuento: number;
}, inicioMap: Map<string, number>, finMap: Map<string, number>, finNumberToDate: Map<number, string>, maxFinNumber?: number) {
  const now = new Date();
  const nowNum = finMap.get(normalizeDateStr(now)) ?? maxFinNumber;
  const assignedNum = input.assignedAt ? inicioMap.get(normalizeDateStr(input.assignedAt)) : undefined;

  let diasGestion: number | null = null;
  if (assignedNum !== undefined && nowNum !== undefined) {
    const gestionRef = input.gestionAt ?? now;
    const gestionNum = finMap.get(normalizeDateStr(gestionRef)) ?? (input.gestionAt ? undefined : nowNum);
    if (gestionNum !== undefined) {
      diasGestion = (gestionNum - assignedNum) - input.diasDescuento;
    }
  }

  let fechaTentativaGestion: string | null = null;
  if (input.gestionAt) {
    fechaTentativaGestion = input.gestionAt.toISOString();
  } else if (assignedNum !== undefined && input.ansOportunidad != null) {
    const offset = input.ansOportunidad + (input.diasDescuento || 0);
    fechaTentativaGestion = finNumberToDate.get(assignedNum + offset) ?? null;
  }

  let diasPasados: number | null = null;
  let cumplimiento: "Cumple" | "No cumple" | null = null;
  if (assignedNum !== undefined && input.ansOportunidad != null && nowNum !== undefined) {
    const vencimientoNum = assignedNum + input.ansOportunidad + (input.diasDescuento || 0);
    const refNum = input.gestionAt
      ? finMap.get(normalizeDateStr(input.gestionAt))
      : nowNum;
    if (refNum !== undefined) {
      diasPasados = vencimientoNum - refNum;
      cumplimiento = diasPasados >= 0 ? "Cumple" : "No cumple";
    }
  }

  return { diasGestion, fechaTentativaGestion, diasPasados, cumplimiento };
}

function statusLabel(status: WorkOrderStatus) {
  const map: Record<WorkOrderStatus, string> = {
    DRAFT: "Borrador",
    CREATED: "Creada",
    ASSIGNED: "Asignada",
    IN_PROGRESS: "En ejecución",
    ON_HOLD: "En pausa",
    COMPLETED: "Completada",
    CANCELLED: "Cancelada",
    EXCLUDED: "Excluida",
    FACTURADA: "Facturada",
    GESTIONADA: "Gestionada",
    CERRADA: "Cerrada",
    ASIGNADA: "Asignada",
    EN_EJECUCION: "En ejecución",
    DEVUELTA: "Devuelta"
  };
  return map[status] ?? status;
}

function parseBogotaDateOnly(value: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (m) {
    const y = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    const d = parseInt(m[3], 10);
    return new Date(Date.UTC(y, mo - 1, d, 5, 0, 0));
  }
  return new Date(value);
}

function addDays(date: Date, days: number) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function isEntregada(subestado: string | null) {
  const v = (subestado ?? "").trim().toLowerCase();
  if (!v) return false;
  return v === "entregada" || v === "entregado" || v.includes("entregad");
}

function diffByCalendar(inicioMap: Map<string, number>, finMap: Map<string, number>, start: Date | null, end: Date | null) {
  if (!start || !end) return null;
  const startNum = inicioMap.get(normalizeDateStr(start));
  const endNum = finMap.get(normalizeDateStr(end));
  if (startNum === undefined || endNum === undefined) return null;
  return Math.max(0, endNum - startNum);
}

function diffByCalendarEndNow(inicioMap: Map<string, number>, finMap: Map<string, number>, start: Date | null, end: Date | null, now: Date) {
  if (!start) return null;
  return diffByCalendar(inicioMap, finMap, start, end ?? now);
}

function colorByThreshold(value: number | null, threshold: number): "green" | "yellow" | "red" | null {
  if (value === null) return null;
  if (value > threshold) return "red";
  const warnWindow = 2;
  return value > threshold - warnWindow ? "yellow" : "green";
}

exportsRouter.get("/general.csv", requireAuth, requirePermission("EXPORTES"), async (req, res) => {
  const parsed = dateRangeSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_QUERY" });
    return;
  }

  const { dateStart, dateEnd } = parsed.data;
  const start = dateStart ? toDateStart(dateStart) : null;
  const end = dateEnd ? toDateEnd(dateEnd) : null;

  const where = {
    ...(start || end
      ? {
          assignedAt: {
            ...(start ? { gte: start } : {}),
            ...(end ? { lte: end } : {})
          }
        }
      : {})
  };

  const [calendar, orders] = await Promise.all([
    getCalendarRows(),
    prisma.workOrder.findMany({
      where,
      orderBy: { assignedAt: "asc" },
      select: {
        code: true,
        status: true,
        gestorCc: true,
        gestorNombre: true,
        tipoIncremento: true,
        oportunidad: true,
        ansOportunidad: true,
        assignedAt: true,
        gestionAt: true,
        diasDescuento: true
      }
    })
  ]);

  const { inicioMap, finMap, finNumberToDate, maxFinNumber } = buildCalendarMaps(calendar);

  const headers = [
    "OT",
    "Estado",
    "Gestor",
    "Gestor CC",
    "Tipo Incremento",
    "Oportunidad",
    "ANS",
    "Fecha Asignación",
    "Fecha Gestión",
    "Fecha tentativa/Gestión",
    "D. Descuento",
    "Días Gestión",
    "D. Pasados",
    "Cumple"
  ];

  const rows = orders.map((o) => {
    const derived = computeDerived(
      {
        assignedAt: o.assignedAt,
        gestionAt: o.gestionAt,
        ansOportunidad: o.ansOportunidad,
        diasDescuento: o.diasDescuento
      },
      inicioMap,
      finMap,
      finNumberToDate,
      maxFinNumber
    );

    return [
      o.code,
      statusLabel(o.status),
      o.gestorNombre ?? "",
      o.gestorCc ?? "",
      o.tipoIncremento ?? "",
      o.oportunidad ?? "",
      o.ansOportunidad ?? "",
      o.assignedAt?.toISOString() ?? "",
      o.gestionAt?.toISOString() ?? "",
      derived.fechaTentativaGestion ?? "",
      o.diasDescuento,
      derived.diasGestion ?? "",
      derived.diasPasados ?? "",
      derived.cumplimiento ?? ""
    ];
  });

  const csv = toCsv(headers, rows);
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="reporte_general.csv"`);
  res.send(csv);
});

exportsRouter.get("/orders.csv", requireAuth, requirePermission("EXPORTES"), async (req, res) => {
  const querySchema = z.object({
    status: z.union([statusSchema, z.array(statusSchema)]).optional(),
    search: z.string().min(1).optional(),
    gestor: z.string().min(1).optional(),
    oportunidad: z.string().min(1).optional(),
    dateField: z.enum(["assignedAt", "gestionAt"]).optional(),
    dateStart: z.string().optional(),
    dateEnd: z.string().optional(),
    colorFilter: z.enum(["red", "green"]).optional()
  });

  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_QUERY" });
    return;
  }

  const { status, search, gestor, oportunidad, dateField, dateStart, dateEnd, colorFilter } = parsed.data;
  const start = dateStart ? toDateStart(dateStart) : null;
  const end = dateEnd ? toDateEnd(dateEnd) : null;

  const where: Prisma.WorkOrderWhereInput = {
    ...(gestor ? { gestorNombre: { contains: gestor } } : {}),
    ...(oportunidad ? { oportunidad: { contains: oportunidad } } : {}),
    ...(search
      ? {
          OR: [
            { code: { contains: search } },
            { title: { contains: search } },
            { gestorNombre: { contains: search } },
            { oportunidad: { contains: search } }
          ]
        }
      : {})
  };

  if (status) {
    const statusArray = Array.isArray(status) ? status : [status];
    const conditions: Prisma.WorkOrderWhereInput[] = [{ status: { in: statusArray as unknown as WorkOrderStatus[] } }];
    if (statusArray.includes("DEVUELTA")) conditions.push({ estadoSecundario: "DEVUELTA" });
    where.OR = conditions;
  }

  if (dateField && (start || end)) {
    const range = {
      ...(start ? { gte: start } : {}),
      ...(end ? { lte: end } : {})
    };
    if (dateField === "assignedAt") where.assignedAt = range;
    if (dateField === "gestionAt") where.gestionAt = range;
  }

  const [calendar, orders] = await Promise.all([
    getCalendarRows(),
    prisma.workOrder.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      select: {
        code: true,
        status: true,
        gestorCc: true,
        gestorNombre: true,
        tipoIncremento: true,
        oportunidad: true,
        ansOportunidad: true,
        assignedAt: true,
        gestionAt: true,
        diasDescuento: true
      }
    })
  ]);

  const { inicioMap, finMap, finNumberToDate, maxFinNumber } = buildCalendarMaps(calendar);

  const codes = orders.map((o) => o.code);
  const [baremos, enelRows, novedades, devoluciones] = await Promise.all([
    prisma.actividadBaremo.findMany({
      where: { codigo: { in: codes } },
      select: { codigo: true, totalBarSum: true, ansRef: true, ansCalc: true }
    }),
    prisma.recorridoIncremento.findMany({
      where: { orderCode: { in: codes }, responsable: "ENEL", diasEnel: { not: null } },
      select: { orderCode: true, nombreIncremento: true, fechaInicio: true, diasEnel: true }
    }),
    prisma.novedad.findMany({
      where: { workOrder: { code: { in: codes } }, fechaFin: { not: null } },
      select: { workOrder: { select: { code: true } }, fechaInicio: true, fechaFin: true }
    }),
    prisma.workOrderHistory.findMany({
      where: {
        workOrder: { code: { in: codes } },
        note: { contains: "Descuento por devolución" },
        fechaInicio: { not: null },
        fechaFin: { not: null }
      },
      select: { workOrder: { select: { code: true } }, fechaInicio: true, fechaFin: true }
    })
  ]);

  const baremoMap = new Map(baremos.map((b) => [b.codigo, b]));
  const byOrderAndInc = new Map<string, Array<[number, number]>>();
  for (const r of enelRows) {
    const startNum = inicioMap.get(normalizeDateStr(r.fechaInicio));
    if (startNum === undefined) continue;
    const endNum = startNum + (r.diasEnel ?? 0);
    const key = `${r.orderCode}||${r.nombreIncremento}`;
    const arr = byOrderAndInc.get(key) ?? [];
    arr.push([startNum, endNum]);
    byOrderAndInc.set(key, arr);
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
  const enelSumMap = new Map<string, number>();
  for (const [key, intervals] of byOrderAndInc.entries()) {
    const orderCode = key.split("||")[0] ?? "";
    if (!orderCode) continue;
    const raw = unionLen(intervals);
    const val = raw === 0 && intervals.length > 0 ? 1 : raw;
    enelSumMap.set(orderCode, (enelSumMap.get(orderCode) ?? 0) + val);
  }

  const novedadSumMap = new Map<string, number>();
  for (const n of novedades) {
    const iniNum = inicioMap.get(normalizeDateStr(new Date(n.fechaInicio)));
    const finNum = n.fechaFin ? finMap.get(normalizeDateStr(new Date(n.fechaFin))) : undefined;
    if (iniNum !== undefined && finNum !== undefined) {
      const diff = finNum - iniNum;
      if (diff > 0) {
        novedadSumMap.set(n.workOrder.code, (novedadSumMap.get(n.workOrder.code) ?? 0) + diff);
      }
    }
  }

  const devolucionSumMap = new Map<string, number>();
  for (const d of devoluciones) {
    const iniNum = d.fechaInicio ? inicioMap.get(normalizeDateStr(new Date(d.fechaInicio))) : undefined;
    const finNum = d.fechaFin ? finMap.get(normalizeDateStr(new Date(d.fechaFin))) : undefined;
    if (iniNum !== undefined && finNum !== undefined) {
      const diff = finNum - iniNum;
      if (diff > 0) {
        devolucionSumMap.set(d.workOrder.code, (devolucionSumMap.get(d.workOrder.code) ?? 0) + diff);
      }
    }
  }

  const headers = [
    "OT",
    "Estado",
    "Gestor",
    "Gestor CC",
    "Tipo Incremento",
    "Oportunidad",
    "ANS",
    "Fecha Asignación",
    "Fecha Gestión",
    "Fecha tentativa/Gestión",
    "Baremo",
    "R. Incrementos",
    "D. Devoluciones",
    "D. Novedades",
    "D. Descuento Total",
    "Días Gestión",
    "D. Pasados",
    "Cumple"
  ];

  const rows = orders
    .map((o): (string | number)[] | null => {
      const derived = computeDerived(
        {
          assignedAt: o.assignedAt,
          gestionAt: o.gestionAt,
          ansOportunidad: o.ansOportunidad,
          diasDescuento: o.diasDescuento
        },
        inicioMap,
        finMap,
        finNumberToDate,
        maxFinNumber
      );

      const baremo = baremoMap.get(o.code);
      const baremoInt = typeof baremo?.ansCalc === "number" ? Math.round(baremo.ansCalc) : 0;
      const diasEnel = enelSumMap.get(o.code) ?? 0;
      const diasNovedades = novedadSumMap.get(o.code) ?? 0;
      const diasDevoluciones = devolucionSumMap.get(o.code) ?? 0;
      const extraDescuento = baremoInt + diasEnel;

      const totalDiasDescuento = o.diasDescuento + extraDescuento;
      const diasGestion = derived.diasGestion == null ? null : Math.max(0, derived.diasGestion - extraDescuento);
      const diasPasados = derived.diasPasados == null ? null : derived.diasPasados + extraDescuento;

      const assignedNum = o.assignedAt ? inicioMap.get(normalizeDateStr(o.assignedAt)) : undefined;
      const fechaTentativaGestion =
        o.gestionAt
          ? o.gestionAt.toISOString()
          : assignedNum !== undefined && o.ansOportunidad != null
            ? finNumberToDate.get(assignedNum + o.ansOportunidad + totalDiasDescuento) ?? derived.fechaTentativaGestion
            : derived.fechaTentativaGestion;

      const cumplimiento =
        o.status === "EXCLUDED"
          ? "Cumple"
          : diasPasados == null
            ? derived.cumplimiento
            : diasPasados >= 0
              ? "Cumple"
              : "No cumple";

      if (colorFilter) {
        const isRed = cumplimiento === "No cumple";
        if (colorFilter === "red" && !isRed) return null;
        if (colorFilter === "green" && isRed) return null;
      }

      return [
        o.code,
        statusLabel(o.status),
        o.gestorNombre ?? "",
        o.gestorCc ?? "",
        o.tipoIncremento ?? "",
        o.oportunidad ?? "",
        o.ansOportunidad ?? "",
        o.assignedAt?.toISOString() ?? "",
        o.gestionAt?.toISOString() ?? "",
        fechaTentativaGestion ?? "",
        baremoInt,
        diasEnel,
        diasDevoluciones,
        diasNovedades,
        totalDiasDescuento,
        diasGestion ?? "",
        diasPasados ?? "",
        cumplimiento ?? ""
      ];
    })
    .filter((r): r is (string | number)[] => r !== null);

  const csv = toCsv(headers, rows);
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="ordenes.csv"`);
  res.send(csv);
});

exportsRouter.get("/levantamientos.csv", requireAuth, requirePermission("EXPORTES"), async (req, res) => {
  const querySchema = z.object({
    search: z.string().min(1).optional(),
    nivelTension: z.string().min(1).optional(),
    cuadrilla: z.string().min(1).optional(),
    tipoOt: z.string().min(1).optional(),
    entrega: z.string().min(1).optional(),
    estado: z.string().min(1).optional(),
    etapa: z.enum(["ASIGNACION", "PRIMER_ELEMENTO", "ENTREGA_POSTPROCESO", "APROBACION_POSTPROCESO", "GESTION"]).optional(),
    fechaFiltro: z.enum(["PRIMER_ELEMENTO", "ASIGNACION"]).optional(),
    asignacionStart: z.string().min(1).optional(),
    asignacionEnd: z.string().min(1).optional(),
    dateStart: z.string().optional(),
    dateEnd: z.string().optional(),
    diasAsignaColor: z.enum(["red", "yellow", "green"]).optional(),
    diasAprobacionPostColor: z.enum(["red", "yellow", "green"]).optional(),
    diasCierreColor: z.enum(["red", "yellow", "green"]).optional(),
    diasGestionTotalColor: z.enum(["red", "yellow", "green"]).optional()
  });

  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_QUERY" });
    return;
  }

  const {
    search,
    nivelTension,
    cuadrilla,
    tipoOt,
    entrega,
    estado,
    etapa,
    fechaFiltro,
    asignacionStart,
    asignacionEnd,
    dateStart,
    dateEnd,
    diasAsignaColor,
    diasAprobacionPostColor,
    diasCierreColor,
    diasGestionTotalColor
  } = parsed.data;

  const parseDay = (value: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!m) return null;
    const d = parseBogotaDateOnly(value.trim());
    return Number.isNaN(d.getTime()) ? null : d;
  };

  const startRaw = asignacionStart ?? dateStart;
  const endRaw = asignacionEnd ?? dateEnd;
  const startDate = startRaw ? parseDay(startRaw) : null;
  const endDate = endRaw ? parseDay(endRaw) : null;
  if ((startRaw && !startDate) || (endRaw && !endDate)) {
    res.status(400).json({ error: "INVALID_DATE_FILTER" });
    return;
  }
  const endExclusive = endDate ? new Date(endDate.getTime() + 24 * 60 * 60 * 1000) : null;

  const field = fechaFiltro === "ASIGNACION" ? "fechaAsignacion" : "fechaPrimerElemento";

  const where: Prisma.LevantamientoWhereInput = {
    ...(nivelTension ? { nivelTension: { contains: nivelTension } } : {}),
    ...(cuadrilla ? { cuadrilla: { equals: cuadrilla } } : {}),
    ...(tipoOt ? { tipoOtLevantamiento: { equals: tipoOt } } : {}),
    ...(entrega ? { entregaLevantamiento: { equals: entrega } } : {}),
    ...(search ? { orderCode: { contains: search } } : {}),
    ...(startDate || endExclusive
      ? {
          ...(field === "fechaAsignacion"
            ? {
                fechaAsignacion: {
                  ...(startDate ? { gte: startDate } : {}),
                  ...(endExclusive ? { lt: endExclusive } : {})
                }
              }
            : {
                fechaPrimerElemento: {
                  ...(startDate ? { gte: startDate } : {}),
                  ...(endExclusive ? { lt: endExclusive } : {})
                }
              })
        }
      : {})
  };
  const whereWithEstado: Prisma.LevantamientoWhereInput =
    estado && estadoVariants(estado).length
      ? {
          AND: [
            where,
            {
              OR: estadoVariants(estado).map((x) => ({
                estado: { equals: x, mode: "insensitive" }
              }))
            }
          ]
        }
      : where;

  const [rows, calendar] = await Promise.all([
    prisma.levantamiento.findMany({
      where: whereWithEstado,
      orderBy: field === "fechaAsignacion" ? { fechaAsignacion: "desc" } : { fechaPrimerElemento: "desc" },
      select: {
        orderCode: true,
        nivelTension: true,
        estado: true,
        subestado: true,
        cuadrilla: true,
        entregaLevantamiento: true,
        tipoOtLevantamiento: true,
        entregaKeyLevantamiento: true,
        fechaAprobacionValorizacionSt: true,
        fechaAsignacion: true,
        fechaPrimerElemento: true,
        fechaEntregaPostproceso: true,
        fechaAprobacionPostproceso: true,
        fechaGestion: true
      }
    }),
    getCalendarRows()
  ]);

  const inicioMap = new Map<string, number>();
  const finMap = new Map<string, number>();
  const finNumberToDate = new Map<number, string>();
  for (const c of calendar) {
    const key = normalizeDateStr(c.date);
    inicioMap.set(key, c.dayNumber);
    const finNum = c.dayNumberFin ?? c.dayNumber;
    finMap.set(key, finNum);
    finNumberToDate.set(finNum, key);
  }

  const codes = rows.map((r) => r.orderCode);
  const [wo, novedades] = await Promise.all([
    codes.length ? prisma.workOrder.findMany({ where: { code: { in: codes } }, select: { id: true, code: true } }) : [],
    codes.length
      ? prisma.novedad.findMany({
          where: { workOrder: { code: { in: codes } }, fechaFin: { not: null } },
          select: { workOrder: { select: { code: true } }, fechaInicio: true, fechaFin: true }
        })
      : []
  ]);

  const idToCode = new Map(wo.map((o) => [o.id, o.code]));
  const histories = wo.length
    ? await prisma.workOrderHistory.findMany({
        where: { workOrderId: { in: wo.map((o) => o.id) }, note: "Cierre SAIT", fechaInicio: { not: null } },
        select: { workOrderId: true, fechaInicio: true, changedAt: true },
        orderBy: { changedAt: "desc" }
      })
    : [];
  const cierreSaitByCode = new Map<string, Date>();
  for (const h of histories) {
    const code = idToCode.get(h.workOrderId);
    if (!code) continue;
    if (cierreSaitByCode.has(code)) continue;
    const d = parseBogotaDateOnly(String(h.fechaInicio ?? ""));
    if (!Number.isNaN(d.getTime())) cierreSaitByCode.set(code, d);
  }

  const novedadSumByCode = new Map<string, number>();
  for (const n of novedades) {
    const iniNum = inicioMap.get(normalizeDateStr(n.fechaInicio));
    const finNum = n.fechaFin ? finMap.get(normalizeDateStr(n.fechaFin)) : undefined;
    if (iniNum !== undefined && finNum !== undefined) {
      const diff = finNum - iniNum;
      if (diff >= 0) novedadSumByCode.set(n.workOrder.code, (novedadSumByCode.get(n.workOrder.code) ?? 0) + (diff + 1));
    }
  }

  const SLA_ASIGNA_DIAS = 2;
  const SLA_APROBACION_POST_DIAS = 3;
  const THRESHOLD_DIAS_CIERRE = 3;
  const now = new Date();

  const headers = [
    "Orden Trabajo",
    "Nivel de Tensión",
    "Estado",
    "Subestado",
    "Cuadrilla",
    "Entrega",
    "Tipo OT",
    "Tipo4_Entrega",
    "Fecha Primer Elemento",
    "Fecha Entrega Postproceso",
    "Fecha Aprobación Postproceso",
    "Fecha Gestión",
    "Fecha Gestión Calculada",
    "Días Asigna",
    "Días aprobación Post",
    "Días cierre",
    "Días novedades",
    "Días gestión total",
    "Etapa"
  ];

  const items = rows
    .map((r) => {
      const baseNum = r.fechaPrimerElemento ? inicioMap.get(normalizeDateStr(r.fechaPrimerElemento)) : undefined;
      const diasNovedades = novedadSumByCode.get(r.orderCode) ?? 0;
      const vencimientoNum = baseNum !== undefined ? baseNum + 8 + diasNovedades : undefined;
      const fechaGestionCalculada =
        !r.fechaGestion && vencimientoNum !== undefined
          ? (() => {
              const targetKey = finNumberToDate.get(vencimientoNum) ?? null;
              return targetKey ? parseBogotaDateOnly(targetKey) : null;
            })()
          : null;
      const fechaGestionEfectiva = r.fechaGestion ?? fechaGestionCalculada;

      const asignaStartNum = r.fechaAprobacionValorizacionSt ? inicioMap.get(normalizeDateStr(r.fechaAprobacionValorizacionSt)) : undefined;
      const asignaRefNum = finMap.get(normalizeDateStr(r.fechaAsignacion ?? now));
      const asignaDeadlineNum = asignaStartNum !== undefined ? asignaStartNum + SLA_ASIGNA_DIAS + diasNovedades : undefined;
      const diasAsigna = asignaDeadlineNum !== undefined && asignaRefNum !== undefined ? asignaDeadlineNum - asignaRefNum : null;

      const entregaPost =
        r.fechaEntregaPostproceso ??
        cierreSaitByCode.get(r.orderCode) ??
        (r.fechaPrimerElemento && isEntregada(r.subestado) ? addDays(r.fechaPrimerElemento, 1) : null);
      const aprobRef = entregaPost ?? now;
      const aprobEndNum = finMap.get(normalizeDateStr(aprobRef));
      const aprobDeadlineNum = baseNum !== undefined ? baseNum + SLA_APROBACION_POST_DIAS + diasNovedades : undefined;
      const diasAprobacionPost = aprobDeadlineNum !== undefined && aprobEndNum !== undefined ? aprobDeadlineNum - aprobEndNum : null;

      const cierreStartNum = r.fechaAprobacionPostproceso ? inicioMap.get(normalizeDateStr(r.fechaAprobacionPostproceso)) : undefined;
      const cierreDeadlineNum = cierreStartNum !== undefined ? cierreStartNum + THRESHOLD_DIAS_CIERRE + diasNovedades : undefined;
      const cierreRefNum = finMap.get(normalizeDateStr(r.fechaGestion ?? now));
      const diasCierre = cierreDeadlineNum !== undefined && cierreRefNum !== undefined ? cierreDeadlineNum - cierreRefNum : null;

      const refDate = r.fechaGestion ?? now;
      const refNum = finMap.get(normalizeDateStr(refDate));
      const diasGestionTotal = vencimientoNum !== undefined && refNum !== undefined ? vencimientoNum - refNum : null;

      const entregaKey =
        r.entregaKeyLevantamiento ??
        (() => {
          const t = (r.tipoOtLevantamiento ?? "").trim();
          const e = (r.entregaLevantamiento ?? "").trim();
          if (!t || !e) return null;
          return `${t.slice(0, 4).toUpperCase()}_${e}`;
        })();

      const diasAsignaColorCalc = diasAsigna === null ? null : diasAsigna < 0 ? "red" : diasAsigna <= 1 ? "yellow" : "green";
      const diasAprobacionPostColorCalc =
        diasAprobacionPost === null ? null : diasAprobacionPost < 0 ? "red" : diasAprobacionPost <= 2 ? "yellow" : "green";
      const diasCierreColorCalc = diasCierre === null ? null : diasCierre < 0 ? "red" : diasCierre <= 2 ? "yellow" : "green";
      const diasGestionTotalColorCalc =
        diasGestionTotal === null ? null : diasGestionTotal < 0 ? "red" : diasGestionTotal <= 2 ? "yellow" : "green";

      const etapaCalc =
        r.fechaGestion
          ? "GESTION"
          : r.fechaAprobacionPostproceso
            ? "APROBACION_POSTPROCESO"
            : entregaPost
              ? "ENTREGA_POSTPROCESO"
              : r.fechaPrimerElemento
                ? "PRIMER_ELEMENTO"
                : r.fechaAsignacion
                  ? "ASIGNACION"
                  : "SIN";

      if (etapa && etapaCalc !== etapa) return null;
      if (diasAsignaColor && diasAsignaColorCalc !== diasAsignaColor) return null;
      if (diasAprobacionPostColor && diasAprobacionPostColorCalc !== diasAprobacionPostColor) return null;
      if (diasCierreColor && diasCierreColorCalc !== diasCierreColor) return null;
      if (diasGestionTotalColor && diasGestionTotalColorCalc !== diasGestionTotalColor) return null;

      return [
        r.orderCode,
        r.nivelTension ?? "",
        r.estado ?? "",
        r.subestado ?? "",
        r.cuadrilla ?? "",
        r.entregaLevantamiento ?? "",
        r.tipoOtLevantamiento ?? "",
        entregaKey ?? "",
        r.fechaPrimerElemento?.toISOString() ?? "",
        entregaPost?.toISOString() ?? "",
        r.fechaAprobacionPostproceso?.toISOString() ?? "",
        fechaGestionEfectiva?.toISOString() ?? "",
        fechaGestionCalculada?.toISOString() ?? "",
        diasAsigna ?? "",
        diasAprobacionPost ?? "",
        diasCierre ?? "",
        diasNovedades,
        diasGestionTotal ?? "",
        etapaCalc
      ];
    })
    .filter((x): x is (string | number)[] => x !== null);

  const csv = toCsv(headers, items);
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="levantamientos.csv"`);
  res.send(csv);
});

exportsRouter.get("/devoluciones.csv", requireAuth, requirePermission("EXPORTES"), async (req, res) => {
  const parsed = dateRangeSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_QUERY" });
    return;
  }

  const { dateStart, dateEnd } = parsed.data;
  const start = dateStart ? toDateStart(dateStart) : null;
  const end = dateEnd ? toDateEnd(dateEnd) : null;

  const calendar = await getCalendarRows();
  const { inicioMap, finMap } = buildCalendarMaps(calendar);

  const histories = await prisma.workOrderHistory.findMany({
    where: {
      note: { contains: "Descuento por devolución" },
      workOrder: {
        ...(start || end
          ? {
              assignedAt: {
                ...(start ? { gte: start } : {}),
                ...(end ? { lte: end } : {})
              }
            }
          : {})
      }
    },
    orderBy: { changedAt: "asc" },
    select: {
      changedAt: true,
      workOrder: { select: { code: true, assignedAt: true, gestorNombre: true } },
      fechaInicio: true,
      fechaFin: true,
      note: true
    }
  });

  const headers = ["OT", "Gestor", "Fecha Asignación", "Fecha Devolución", "Fecha Respuesta", "Días Descuento", "Nota", "Registrado"];
  const rows = histories.map((h) => {
    const iniNum = h.fechaInicio ? inicioMap.get(normalizeDateStr(new Date(h.fechaInicio))) : undefined;
    const finNum = h.fechaFin ? finMap.get(normalizeDateStr(new Date(h.fechaFin))) : undefined;
    const diff = iniNum !== undefined && finNum !== undefined ? finNum - iniNum : "";
    return [
      h.workOrder.code,
      h.workOrder.gestorNombre ?? "",
      h.workOrder.assignedAt?.toISOString() ?? "",
      h.fechaInicio ?? "",
      h.fechaFin ?? "",
      diff,
      h.note ?? "",
      h.changedAt.toISOString()
    ];
  });

  const csv = toCsv(headers, rows);
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="reporte_devoluciones.csv"`);
  res.send(csv);
});

// Informe de exclusión por tiempos (Excel con Resumen por OT, Detalle novedades, Historial y Criterios).
exportsRouter.get("/historial.xlsx", requireAuth, requirePermission("EXPORTES"), informeExclusionHandler);

// Export plano anterior (se conserva por compatibilidad).
exportsRouter.get("/historial.csv", requireAuth, requirePermission("EXPORTES"), async (req, res) => {
  const parsed = dateRangeSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_QUERY" });
    return;
  }

  const { dateStart, dateEnd } = parsed.data;
  const start = dateStart ? toDateStart(dateStart) : null;
  const end = dateEnd ? toDateEnd(dateEnd) : null;

  const calendar = await getCalendarRows();
  const { inicioMap, finMap } = buildCalendarMaps(calendar);

  const histories = await prisma.workOrderHistory.findMany({
    where: {
      workOrder: {
        ...(start || end
          ? {
              assignedAt: {
                ...(start ? { gte: start } : {}),
                ...(end ? { lte: end } : {})
              }
            }
          : {})
      }
    },
    orderBy: [{ workOrderId: "asc" }, { changedAt: "asc" }],
    select: {
      changedAt: true,
      fromStatus: true,
      toStatus: true,
      note: true,
      noteDetail: true,
      fechaInicio: true,
      fechaFin: true,
      workOrder: { select: { code: true, assignedAt: true } }
    }
  });

  const headers = [
    "OT",
    "Fecha Asignación",
    "Cambiado",
    "Desde",
    "Hacia",
    "Nota",
    "Detalle",
    "Fecha Inicio",
    "Fecha Fin",
    "Días"
  ];

  const rows = histories.map((h) => {
    const iniNum = h.fechaInicio ? inicioMap.get(normalizeDateStr(new Date(h.fechaInicio))) : undefined;
    const finNum = h.fechaFin ? finMap.get(normalizeDateStr(new Date(h.fechaFin))) : undefined;
    const diff = iniNum !== undefined && finNum !== undefined ? finNum - iniNum : "";

    return [
      h.workOrder.code,
      h.workOrder.assignedAt?.toISOString() ?? "",
      h.changedAt.toISOString(),
      h.fromStatus ?? "",
      h.toStatus,
      h.note ?? "",
      h.noteDetail ?? "",
      h.fechaInicio ?? "",
      h.fechaFin ?? "",
      diff
    ];
  });

  const csv = toCsv(headers, rows);
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="reporte_historial.csv"`);
  res.send(csv);
});

exportsRouter.get("/novedades-enel.csv", requireAuth, requirePermission("EXPORTES"), async (req, res) => {
  const pausedOrders = await prisma.workOrder.findMany({
    where: {
      status: "ON_HOLD"
    },
    orderBy: [{ gestorNombre: "asc" }, { code: "asc" }],
    select: {
      id: true,
      code: true,
      gestorNombre: true,
      assignedAt: true,
      lastStatusChangeAt: true,
      status: true
    }
  });

  const workOrderIds = pausedOrders.map((order) => order.id);
  const orderCodes = pausedOrders.map((order) => order.code);

  const [openNovedades, backlogPauses, pauseHistories] = await Promise.all([
    workOrderIds.length
      ? prisma.novedad.findMany({
          where: {
            workOrderId: { in: workOrderIds },
            fechaFin: null
          },
          orderBy: [{ fechaInicio: "desc" }, { updatedAt: "desc" }],
          select: {
            workOrderId: true,
            fechaInicio: true,
            descripcion: true,
            detalle: true
          }
        })
      : Promise.resolve([]),
    orderCodes.length
      ? prisma.backlog.findMany({
          where: {
            orderCode: { in: orderCodes },
            fechaFin: null
          },
          orderBy: [{ fechaInicio: "desc" }, { updatedAt: "desc" }],
          select: {
            orderCode: true,
            responsable: true,
            categoria: true,
            nota: true,
            dependencia: true,
            etDepe: true,
            nombreIncrementoSait: true,
            estado: true,
            subestado: true,
            fechaInicio: true,
            fechaFin: true,
            fechaReporte: true
          }
        })
      : Promise.resolve([]),
    workOrderIds.length
      ? prisma.workOrderHistory.findMany({
          where: {
            workOrderId: { in: workOrderIds },
            toStatus: "ON_HOLD"
          },
          orderBy: [{ changedAt: "desc" }],
          select: {
            workOrderId: true,
            changedAt: true,
            fromStatus: true,
            note: true,
            noteDetail: true,
            fechaInicio: true,
            fechaFin: true
          }
        })
      : Promise.resolve([])
  ]);

  const openNovedadByOrderId = new Map<string, (typeof openNovedades)[number]>();
  for (const novedad of openNovedades) {
    if (!openNovedadByOrderId.has(novedad.workOrderId)) {
      openNovedadByOrderId.set(novedad.workOrderId, novedad);
    }
  }

  const backlogByOrderCode = new Map<string, (typeof backlogPauses)[number]>();
  for (const backlog of backlogPauses) {
    if ((backlog.responsable ?? "").trim().toUpperCase() !== "ENEL") continue;
    if (!backlogByOrderCode.has(backlog.orderCode)) {
      backlogByOrderCode.set(backlog.orderCode, backlog);
    }
  }

  const pauseHistoryByOrderId = new Map<string, (typeof pauseHistories)[number]>();
  for (const history of pauseHistories) {
    if (!pauseHistoryByOrderId.has(history.workOrderId)) {
      pauseHistoryByOrderId.set(history.workOrderId, history);
    }
  }

  const headers = [
    "OT",
    "Gestor",
    "Estado",
    "Fuente Pausa",
    "Observacion",
    "DEPENDENCIA",
    "ET_DEPE",
    "Detalle",
    "Fecha Inicio Pausa",
    "Fecha Fin Novedad",
    "Fecha Reporte",
    "Ultimo Cambio Estado",
    "Fecha Asignacion"
  ];

  const rows = pausedOrders.map((order) => {
    const openNovedad = openNovedadByOrderId.get(order.id);
    const backlog = backlogByOrderCode.get(order.code);
    const history = pauseHistoryByOrderId.get(order.id);

    let source = "";
    let observation = "";
    let detail = "";
    let pauseStartedAt = "";
    let pauseEndedAt = "";
    let reportDate = "";
    let dependencia = "";
    let etDepe = "";

    if (openNovedad) {
      source = "Novedad abierta";
      observation = openNovedad.descripcion;
      detail = openNovedad.detalle;
      pauseStartedAt = openNovedad.fechaInicio.toISOString();
    } else if (backlog) {
      source = "Backlog ENEL";
      observation = backlog.categoria?.trim() || "";
      dependencia = backlog.dependencia?.trim() || "";
      etDepe = backlog.etDepe?.trim() || "";
      detail = [
        backlog.nombreIncrementoSait ? `Incremento=${backlog.nombreIncrementoSait}` : "",
        backlog.estado ? `Estado=${backlog.estado}` : "",
        backlog.subestado ? `Subestado=${backlog.subestado}` : "",
        backlog.nota ? `Nota=${backlog.nota}` : ""
      ]
        .filter(Boolean)
        .join("; ");
      pauseStartedAt = backlog.fechaInicio.toISOString();
      pauseEndedAt = backlog.fechaFin?.toISOString() ?? "";
      reportDate = backlog.fechaReporte?.toISOString() ?? "";
    } else if (history) {
      source = "Historial";
      observation = history.note ?? "";
      detail = history.noteDetail ?? "";
      pauseStartedAt = history.fechaInicio ?? history.changedAt.toISOString();
      pauseEndedAt = history.fechaFin ?? "";
    }

    return [
      order.code,
      order.gestorNombre ?? "",
      order.status,
      source,
      observation,
      dependencia,
      etDepe,
      detail,
      pauseStartedAt,
      pauseEndedAt,
      reportDate,
      order.lastStatusChangeAt?.toISOString() ?? "",
      order.assignedAt?.toISOString() ?? ""
    ];
  });

  const csv = toCsv(headers, rows);
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="novedades_enel.csv"`);
  res.send(csv);
});

exportsRouter.get("/backlog-jobs", requireAuth, requirePermission("EXPORTES"), async (_req, res) => {
  const jobs = await prisma.cargueJob.findMany({
    where: { type: "BACKLOG", status: "DONE" },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      fileName: true,
      createdAt: true,
      startedAt: true,
      finishedAt: true,
      createdBy: { select: { name: true, email: true } }
    }
  });

  res.json(
    jobs.map((j) => {
      const date = j.finishedAt ?? j.createdAt;
      return {
        id: j.id,
        fileName: j.fileName,
        user: j.createdBy?.name || j.createdBy?.email || "",
        date: date.toISOString(),
        label: `${date.toISOString().slice(0, 16).replace("T", " ")} · ${j.fileName}`
      };
    })
  );
});

exportsRouter.get("/pausado-a-ejecucion.csv", requireAuth, requirePermission("EXPORTES"), async (req, res) => {
  const parsed = z
    .object({
      jobId: z.string().optional(),
      dateStart: z.string().optional(),
      dateEnd: z.string().optional()
    })
    .safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_QUERY" });
    return;
  }

  const { jobId, dateStart, dateEnd } = parsed.data;

  const andConditions: Prisma.WorkOrderHistoryWhereInput[] = [
    { fromStatus: "ON_HOLD" },
    { toStatus: "EN_EJECUCION" }
  ];

  let job: { createdAt: Date; startedAt: Date | null; finishedAt: Date | null; createdById: string } | null = null;

  if (jobId) {
    job = await prisma.cargueJob.findUnique({
      where: { id: jobId },
      select: { createdAt: true, startedAt: true, finishedAt: true, createdById: true }
    });
    if (!job) {
      res.status(404).json({ error: "JOB_NOT_FOUND" });
      return;
    }
    andConditions.push({ changedById: job.createdById });
    andConditions.push({
      changedAt: {
        gte: job.startedAt ?? job.createdAt,
        lte: job.finishedAt ?? new Date()
      }
    });
  } else {
    const start = dateStart ? toDateStart(dateStart) : null;
    const end = dateEnd ? toDateEnd(dateEnd) : null;
    if (start || end) {
      andConditions.push({
        changedAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) }
      });
    }
  }

  const histories = await prisma.workOrderHistory.findMany({
    where: { AND: andConditions },
    orderBy: { changedAt: "desc" },
    select: {
      changedAt: true,
      fromStatus: true,
      toStatus: true,
      changedBy: { select: { name: true, email: true } },
      workOrder: { select: { code: true, gestorNombre: true, categoria: true } }
    }
  });

  const codes = Array.from(new Set(histories.map((h) => h.workOrder.code)));

  const backlogs = codes.length
    ? await prisma.backlog.findMany({
        where: { orderCode: { in: codes } },
        orderBy: { updatedAt: "desc" },
        select: {
          orderCode: true,
          nombreIncrementoSait: true,
          fechaInicio: true,
          fechaFin: true,
          categoria: true
        }
      })
    : [];

  const incrementoByCode = new Map<string, string>();
  for (const b of backlogs) {
    if (!incrementoByCode.has(b.orderCode) && b.nombreIncrementoSait) {
      incrementoByCode.set(b.orderCode, b.nombreIncrementoSait);
    }
  }

  // Categoría de la fila de historial inmediatamente anterior (última cerrada antes de la fila en curso)
  const backlogByCode = new Map<string, typeof backlogs>();
  for (const b of backlogs) {
    const list = backlogByCode.get(b.orderCode);
    if (list) list.push(b);
    else backlogByCode.set(b.orderCode, [b]);
  }

  const prevCategoriaByCode = new Map<string, string>();
  for (const [code, rows] of backlogByCode) {
    const sorted = [...rows].sort((a, b) => b.fechaInicio.getTime() - a.fechaInicio.getTime());
    const current = sorted.find((r) => !r.fechaFin) ?? sorted[0];
    if (!current) continue;
    const prev = sorted.find((r) => r.fechaFin && r.fechaInicio.getTime() < current.fechaInicio.getTime());
    if (prev?.categoria) prevCategoriaByCode.set(code, prev.categoria);
  }

  const cargaDate = job ? job.finishedAt ?? job.createdAt : null;

  const headers = [
    "OT",
    "Incremento",
    "Gestor",
    "Estado anterior",
    "Estado nuevo",
    "Fecha del cargue",
    "Usuario que cargó"
  ];

  const rows = histories.map((h) => [
    h.workOrder.code,
    incrementoByCode.get(h.workOrder.code) ?? "",
    h.workOrder.gestorNombre ?? "",
    prevCategoriaByCode.get(h.workOrder.code) ?? "",
    h.workOrder.categoria ?? "",
    (cargaDate ?? h.changedAt).toISOString(),
    h.changedBy?.name || h.changedBy?.email || ""
  ]);

  const csv = toCsv(headers, rows);
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="pausado_a_ejecucion_backlog.csv"`);
  res.send(csv);
});

// Exporte con lo diligenciado en el formulario de Sol. CDS Nuevos (una fila por solicitud).
// Los encabezados usan los mismos nombres que se ven en el formulario.
exportsRouter.get("/sol-cds-nuevos.csv", requireAuth, async (req, res) => {
  const parsed = dateRangeSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_QUERY" });
    return;
  }

  const { dateStart, dateEnd } = parsed.data;
  const start = dateStart ? toDateStart(dateStart) : null;
  const end = dateEnd ? toDateEnd(dateEnd) : null;

  const rows = await prisma.solCdsNuevo.findMany({
    where:
      start || end
        ? { createdAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } }
        : {},
    orderBy: { createdAt: "asc" },
    include: { createdBy: { select: { name: true } } }
  });

  const fechaBogota = (d: Date) =>
    new Intl.DateTimeFormat("es-CO", {
      timeZone: "America/Bogota",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).format(d);

  const headers = [
    "REGISTRO",
    "OT",
    "INCREMENTO",
    "TIPO DE ORDEN",
    "CD",
    "SUBESTACION_SB:ITM",
    "CIRCUITO_STM",
    "COD_CIRCUIT_STM",
    "MARCA",
    "MODELO",
    "PUN_FISICO",
    "DIRECCION",
    "TER_DESC",
    "ORG_DESC",
    "USO_TRAFO",
    "PROPIEDAD",
    "TIP_RED_TRANSFORMADOR",
    "FASE",
    "COORDENADAS X",
    "COORDENADAS Y",
    "FECHA FIN NOVEDAD",
    "DIAS DESCONTADOS",
    "REGISTRADO POR",
    "FECHA REGISTRO"
  ];

  // Nota: las etiquetas CIRCUITO_STM y COD_CIRCUIT_STM del formulario están intercambiadas respecto
  // a los campos guardados (codCircuitStm / circuitoStm); aquí se respeta lo que ve el usuario.
  const data = rows.map((r) => [
    r.registro,
    r.ot,
    r.incremento,
    r.tipoOrden,
    r.cd,
    r.subestacionSbItm,
    r.codCircuitStm,
    r.circuitoStm,
    r.marca,
    r.modelo,
    r.punFisico,
    r.direccion,
    r.terDesc,
    r.orgDesc,
    r.usoTrafo,
    r.propiedad,
    r.tipRedTransformador,
    r.fase,
    r.coordenadasX,
    r.coordenadasY,
    r.fechaFinNovedad ? formatDateDDMMYYYY(r.fechaFinNovedad) : "",
    r.diasDescontados,
    r.createdBy?.name ?? "",
    fechaBogota(r.createdAt)
  ]);

  const csv = toCsv(headers, data);
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="sol_cds_nuevos_formulario.csv"`);
  res.send(csv);
});

exportsRouter.get("/sol-cds-nuevos.txt", requireAuth, async (req, res) => {
  const parsed = dateRangeSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_QUERY" });
    return;
  }

  const { dateStart, dateEnd } = parsed.data;
  const start = dateStart ? toDateStart(dateStart) : null;
  const end = dateEnd ? toDateEnd(dateEnd) : null;
  // Solo salen las solicitudes que aún NO tienen fecha fin de novedad.
  const where = {
    fechaFinNovedad: null,
    ...(start || end
      ? {
          createdAt: {
            ...(start ? { gte: start } : {}),
            ...(end ? { lte: end } : {})
          }
        }
      : {})
  };

  const [rows, mbRows] = await Promise.all([
    prisma.solCdsNuevo.findMany({
      where,
      orderBy: { createdAt: "asc" },
      select: {
        createdAt: true,
        cd: true,
        subestacionSbItm: true,
        codCircuitStm: true,
        circuitoStm: true,
        marca: true,
        modelo: true,
        punFisico: true,
        direccion: true,
        terDesc: true,
        orgDesc: true,
        usoTrafo: true,
        tipRedTransformador: true,
        fase: true,
        propiedad: true,
        coordenadasX: true,
        coordenadasY: true
      }
    }),
    prisma.modeloCategoriaMb.findMany({
      select: { descripcionTipo: true, modelo: true }
    })
  ]);

  const mbByDescripcionTipo = new Map<string, string>();
  for (const r of mbRows) {
    const k = (r.descripcionTipo ?? "").trim();
    const v = (r.modelo ?? "").trim();
    if (!k) continue;
    if (!mbByDescripcionTipo.has(k) && v) mbByDescripcionTipo.set(k, v);
  }

  const fechaCreacionDmy = (d: Date) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Bogota",
      day: "2-digit",
      month: "2-digit",
      year: "numeric"
    }).format(d);
  const lines: string[] = [];
  for (const r of rows) {
    const mbModelo = mbByDescripcionTipo.get(r.modelo.trim()) ?? "";
    const usoTrafo = r.usoTrafo === "ENEL" ? "GE" : r.usoTrafo === "CLIENTE" ? "EX" : "";
    const propiedad = r.propiedad === "ENEL" ? "E" : r.propiedad === "CLIENTE" ? "P" : "";
    const terStart = (r.terDesc ?? "").trim();
    const lFlag = terStart.toUpperCase().startsWith("L") ? "1" : "4";

    const lat = parseFloatFlexible(r.coordenadasY);
    const lon = parseFloatFlexible(r.coordenadasX);
    const utm = lat !== null && lon !== null ? latLonToUtm(lat, lon) : null;

    const fields = [
      r.cd,
      r.subestacionSbItm,
      r.circuitoStm,
      r.codCircuitStm,
      normalizeNumericText(afterFirstSlashBeforeParen(r.modelo)),
      r.marca,
      lastParenContent(mbModelo),
      r.punFisico,
      r.direccion,
      r.terDesc,
      r.orgDesc,
      r.terDesc,
      beforeFirstSlash(mbModelo),
      "Nivel II",
      usoTrafo,
      r.tipRedTransformador,
      r.fase,
      propiedad,
      utm ? String(utm.easting) : "",
      utm ? String(utm.northing) : "",
      "0",
      fechaCreacionDmy(r.createdAt),
      "|",
      lFlag
    ].map((v, idx) => (idx === 22 ? pipeEscapeKeepBars(v) : pipeEscape(v)));

    lines.push(fields.join("|"));
  }

  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="sol_cds_nuevos.txt"`);
  res.send(`${lines.join("\n")}\n`);
});
