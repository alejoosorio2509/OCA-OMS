import { Router } from "express";
import { z } from "zod";
import { prisma } from "../prisma.js";
import { getCalendarRows } from "../calendarCache.js";
import { getDataVersion } from "../dataVersion.js";
import { requireAuth, requirePermission } from "../auth.js";

export const solCdsNuevosRouter = Router();

const bogotaDateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Bogota",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

function normalizeDay(date: Date) {
  return bogotaDateFmt.format(date);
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

async function loadCalendarMaps() {
  const calendar = await getCalendarRows();

  const inicioMap = new Map<string, number>();
  const finMap = new Map<string, number>();

  for (const c of calendar) {
    const key = c.date.toISOString().slice(0, 10);
    inicioMap.set(key, c.dayNumber);
    finMap.set(key, c.dayNumberFin ?? c.dayNumber);
  }

  return { inicioMap, finMap };
}

function diffDiasCalendario(inicio: Date, fin: Date, inicioMap: Map<string, number>, finMap: Map<string, number>) {
  const inicioNum = inicioMap.get(normalizeDay(inicio));
  const finNum = finMap.get(normalizeDay(fin));
  if (inicioNum !== undefined && finNum !== undefined) {
    return finNum - inicioNum;
  }
  const ms = parseBogotaDateOnly(normalizeDay(fin)).getTime() - parseBogotaDateOnly(normalizeDay(inicio)).getTime();
  return Math.round(ms / 86400000);
}

function cleanText(value: string) {
  return value.trim();
}

// Texto libre: el carácter "|" no se permite (se usa como separador en los exportes).
function cleanFreeText(value: string) {
  if (!value.includes("|")) return value.trim();
  return value.replaceAll("|", " ").replace(/\s+/g, " ").trim();
}

function stringEqInsensitive(value: string) {
  return { equals: value, mode: "insensitive" as const };
}

// Listas desplegables del formulario (subestación, circuito, marca, modelo, territorio, organización).
// Ahorro de egress:
//   - Se le piden a la base solo los valores distintos (groupBy = GROUP BY en la base), no las
//     ~13.000 filas completas de los catálogos.
//   - El resultado se guarda en memoria y se reutiliza hasta que cambie algún dato (o 1 hora).
type SolCdsOptions = {
  tipoOrden: string[];
  subestaciones: string[];
  codCircuitStm: string[];
  circuitoStm: string[];
  marcas: string[];
  modelos: string[];
  terDesc: string[];
  orgDesc: string[];
};
const OPTIONS_TTL_MS = 60 * 60_000;
let optionsCache: { data: SolCdsOptions; version: number; at: number } | null = null;
let optionsInflight: Promise<SolCdsOptions> | null = null;

async function loadSolCdsOptions(): Promise<SolCdsOptions> {
  const [subestRows, nomCircRows, codCircRows, marcaRows, modeloRows, orgRows, terRows] = await Promise.all([
    prisma.circuitoSubestacion.groupBy({ by: ["nomSubestacion"] }),
    prisma.circuitoSubestacion.groupBy({ by: ["nomCircuito"] }),
    prisma.circuitoSubestacion.groupBy({ by: ["codCircuito"] }),
    prisma.modeloCategoriaMb.groupBy({ by: ["denominacionFabricante"] }),
    prisma.modeloCategoriaMb.groupBy({ by: ["descripcionTipo"] }),
    prisma.unidadTerritorial.groupBy({ by: ["orgDesc"] }),
    prisma.unidadTerritorial.groupBy({ by: ["terDesc"] })
  ]);

  const uniq = (values: Array<string | null | undefined>) =>
    Array.from(
      new Set(
        values
          .map((v) => (typeof v === "string" ? v.trim() : ""))
          .filter((v) => v.length > 0)
      )
    ).sort((a, b) => a.localeCompare(b));

  // Mismo resultado que antes (incluido el cruce terDesc <- orgDesc y orgDesc <- terDesc que ya tenía el formulario).
  return {
    tipoOrden: ["Inconsistencia", "Incrementos Ex Post", "Incremento por PDL/PST", "VCR", "Levantamiento"],
    subestaciones: uniq(subestRows.map((r) => r.nomSubestacion)),
    codCircuitStm: uniq(nomCircRows.map((r) => r.nomCircuito)),
    circuitoStm: uniq(codCircRows.map((r) => r.codCircuito)),
    marcas: uniq(marcaRows.map((r) => r.denominacionFabricante)),
    modelos: uniq(modeloRows.map((r) => r.descripcionTipo)),
    terDesc: uniq(orgRows.map((r) => r.orgDesc)),
    orgDesc: uniq(terRows.map((r) => r.terDesc))
  };
}

async function getSolCdsOptions(): Promise<SolCdsOptions> {
  const version = getDataVersion();
  if (optionsCache && optionsCache.version === version && Date.now() - optionsCache.at < OPTIONS_TTL_MS) {
    return optionsCache.data;
  }
  if (optionsInflight) return optionsInflight;
  const p = loadSolCdsOptions()
    .then((data) => {
      // Solo se guarda si nadie cambió datos mientras se consultaba.
      if (getDataVersion() === version) optionsCache = { data, version, at: Date.now() };
      return data;
    })
    .finally(() => {
      optionsInflight = null;
    });
  optionsInflight = p;
  return p;
}

solCdsNuevosRouter.get("/options", requireAuth, requirePermission("SOL_CDS_NUEVOS"), async (_req, res) => {
  res.json(await getSolCdsOptions());
});

solCdsNuevosRouter.post("/", requireAuth, requirePermission("SOL_CDS_NUEVOS"), async (req, res) => {
  const bodySchema = z.object({
    ot: z.string().min(1),
    incremento: z.string().min(1).refine((v) => !v.trim().startsWith("2"), { message: "El incremento no puede empezar por 2" }),
    tipoOrden: z.enum(["Inconsistencia", "Incrementos Ex Post", "Incremento por PDL/PST", "VCR", "Levantamiento"]),
    cd: z.string().min(1).refine((v) => /tr/i.test(v), { message: "CD debe contener TR" }),
    subestacionSbItm: z.string().min(1),
    codCircuitStm: z.string().min(1),
    circuitoStm: z.string().min(1),
    marca: z.string().min(1),
    modelo: z.string().min(1),
    punFisico: z.string().min(1),
    direccion: z.string().min(1),
    terDesc: z.string().min(1),
    orgDesc: z.string().min(1),
    usoTrafo: z.enum(["ENEL", "CLIENTE"]),
    propiedad: z.enum(["ENEL", "CLIENTE"]),
    tipRedTransformador: z.enum(["Subterranea", "Aerea"]),
    fase: z.enum(["Trifasico", "Bifasico", "Monofasico"]),
    coordenadasX: z.string().min(1),
    coordenadasY: z.string().min(1)
  });

  const parsed = bodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "INVALID_BODY", details: parsed.error.issues });
    return;
  }

  const data = {
    ...parsed.data,
    ot: cleanFreeText(parsed.data.ot),
    incremento: cleanFreeText(parsed.data.incremento),
    cd: cleanFreeText(parsed.data.cd),
    subestacionSbItm: cleanText(parsed.data.subestacionSbItm),
    codCircuitStm: cleanText(parsed.data.codCircuitStm),
    circuitoStm: cleanText(parsed.data.circuitoStm),
    marca: cleanText(parsed.data.marca),
    modelo: cleanText(parsed.data.modelo),
    punFisico: cleanFreeText(parsed.data.punFisico),
    direccion: cleanFreeText(parsed.data.direccion),
    terDesc: cleanText(parsed.data.terDesc),
    orgDesc: cleanText(parsed.data.orgDesc),
    coordenadasX: cleanFreeText(parsed.data.coordenadasX),
    coordenadasY: cleanFreeText(parsed.data.coordenadasY)
  };

  const [subOk, codOk, circuitoOk, marcaOk, modeloOk, terOk, orgOk] = await Promise.all([
    prisma.circuitoSubestacion.findFirst({
      where: { nomSubestacion: stringEqInsensitive(data.subestacionSbItm) },
      select: { codCircuito: true }
    }),
    prisma.circuitoSubestacion.findFirst({
      where: { nomCircuito: stringEqInsensitive(data.codCircuitStm) },
      select: { codCircuito: true }
    }),
    prisma.circuitoSubestacion.findFirst({
      where: { codCircuito: stringEqInsensitive(data.circuitoStm) },
      select: { codCircuito: true }
    }),
    prisma.modeloCategoriaMb.findFirst({
      where: { denominacionFabricante: stringEqInsensitive(data.marca) },
      select: { id: true }
    }),
    prisma.modeloCategoriaMb.findFirst({
      where: { descripcionTipo: stringEqInsensitive(data.modelo) },
      select: { id: true }
    }),
    prisma.unidadTerritorial.findFirst({
      where: { orgDesc: stringEqInsensitive(data.terDesc) },
      select: { id: true }
    }),
    prisma.unidadTerritorial.findFirst({
      where: { terDesc: stringEqInsensitive(data.orgDesc) },
      select: { id: true }
    })
  ]);

  const details: Array<{ path: string[]; message: string; code: string }> = [];
  if (!subOk) details.push({ path: ["subestacionSbItm"], message: "VALOR_NO_EN_CATALOGO", code: "custom" });
  if (!codOk) details.push({ path: ["codCircuitStm"], message: "VALOR_NO_EN_CATALOGO", code: "custom" });
  if (!circuitoOk) details.push({ path: ["circuitoStm"], message: "VALOR_NO_EN_CATALOGO", code: "custom" });
  if (!marcaOk) details.push({ path: ["marca"], message: "VALOR_NO_EN_CATALOGO", code: "custom" });
  if (!modeloOk) details.push({ path: ["modelo"], message: "VALOR_NO_EN_CATALOGO", code: "custom" });
  if (!terOk) details.push({ path: ["terDesc"], message: "VALOR_NO_EN_CATALOGO", code: "custom" });
  if (!orgOk) details.push({ path: ["orgDesc"], message: "VALOR_NO_EN_CATALOGO", code: "custom" });
  if (details.length) {
    res.status(400).json({ error: "INVALID_BODY", details });
    return;
  }

  const nextRows = (await prisma.$queryRaw`SELECT nextval('"SolCdsNuevo_id_seq"') as id`) as Array<{ id: bigint | number }>;
  const nextIdRaw = nextRows[0]?.id;
  const nextId = typeof nextIdRaw === "bigint" ? Number(nextIdRaw) : Number(nextIdRaw);
  if (!Number.isFinite(nextId) || nextId <= 0) {
    res.status(500).json({ error: "ID_SEQUENCE_ERROR" });
    return;
  }

  const registro = `CDN${String(nextId).padStart(6, "0")}`;

  const created = await prisma.solCdsNuevo.create({
    data: {
      id: nextId,
      registro,
      ...data,
      createdById: req.auth!.sub
    },
    select: {
      id: true,
      registro: true,
      createdAt: true
    }
  });

  // Mientras la novedad no tenga fecha fin, la orden queda pausada (ON_HOLD).
  // No se pausan las órdenes ya Cerradas, Gestionadas o Facturadas.
  let ordenPausada = false;
  try {
    const ordenAPausar = await prisma.workOrder.findUnique({
      where: { code: data.ot },
      select: { id: true, status: true }
    });
    const estadosFinales: string[] = ["CERRADA", "GESTIONADA", "FACTURADA"];
    if (ordenAPausar && ordenAPausar.status !== "ON_HOLD" && !estadosFinales.includes(ordenAPausar.status)) {
      await prisma.workOrder.update({ select: { id: true },
        where: { id: ordenAPausar.id },
        data: { status: "ON_HOLD", lastStatusChangeAt: new Date() }
      });
      await prisma.workOrderHistory.create({ select: { id: true },
        data: {
          workOrderId: ordenAPausar.id,
          fromStatus: ordenAPausar.status,
          toStatus: "ON_HOLD",
          note: `Novedad ${registro} - OT ${data.ot}: orden pausada hasta registrar la fecha fin`,
          changedById: req.auth!.sub
        }
      });
      ordenPausada = true;
    }
  } catch {
    ordenPausada = false;
  }

  res.status(201).json({ ...created, ordenPausada });
});

solCdsNuevosRouter.get("/", requireAuth, requirePermission("SOL_CDS_NUEVOS"), async (req, res) => {
  const all = req.auth?.role === "ADMIN" && (req.query.all === "1" || req.query.all === "true");
  const rows = await prisma.solCdsNuevo.findMany({
    where: all ? {} : { createdById: req.auth!.sub },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true,
      registro: true,
      ot: true,
      incremento: true,
      tipoOrden: true,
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
      propiedad: true,
      tipRedTransformador: true,
      fase: true,
      coordenadasX: true,
      coordenadasY: true,
      fechaFinNovedad: true,
      diasDescontados: true,
      createdAt: true,
      createdById: true,
      createdBy: { select: { name: true, email: true } }
    }
  });
  res.json(rows);
});

solCdsNuevosRouter.patch("/:id/fecha-fin-novedad", requireAuth, requirePermission("SOL_CDS_NUEVOS"), async (req, res) => {
  try {
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const { fechaFin } = z.object({ fechaFin: z.string().min(1) }).parse(req.body);

    const solicitud = await prisma.solCdsNuevo.findUnique({ where: { id } });
    if (!solicitud) {
      res.status(404).json({ error: "SOLICITUD_NOT_FOUND" });
      return;
    }

    const dFin = parseBogotaDateOnly(fechaFin);
    if (isNaN(dFin.getTime())) {
      res.status(400).json({ error: "INVALID_DATE" });
      return;
    }

    // Fecha inicio novedad = fecha de registro de la solicitud
    const fechaInicio = solicitud.createdAt;
    if (dFin.getTime() < parseBogotaDateOnly(normalizeDay(fechaInicio)).getTime()) {
      res.status(400).json({ error: "FECHA_FIN_MENOR_INICIO" });
      return;
    }

    const { inicioMap, finMap } = await loadCalendarMaps();
    const dias = diffDiasCalendario(fechaInicio, dFin, inicioMap, finMap);
    const delta = dias - solicitud.diasDescontados;

    const order = await prisma.workOrder.findUnique({ where: { code: solicitud.ot } });
    if (order && delta !== 0) {
      await prisma.workOrder.update({ select: { id: true },
        where: { id: order.id },
        data: { diasDescuento: { increment: delta } }
      });
    }

    const updated = await prisma.solCdsNuevo.update({
      where: { id },
      data: { fechaFinNovedad: dFin, diasDescontados: dias },
      select: { id: true, fechaFinNovedad: true, diasDescontados: true }
    });

    if (order) {
      const user = await prisma.user.findUnique({
        where: { id: req.auth!.sub },
        select: { name: true, email: true }
      });
      await prisma.workOrderHistory.create({ select: { id: true },
        data: {
          workOrderId: order.id,
          toStatus: order.status,
          note: `Novedad ${solicitud.registro} - OT ${solicitud.ot}`,
          noteDetail: `Fecha inicio: ${normalizeDay(fechaInicio)} | Fecha fin: ${normalizeDay(dFin)} | Días descontados: ${dias} | Usuario: ${
            user?.name || user?.email || req.auth!.sub
          }`,
          fechaInicio: normalizeDay(fechaInicio),
          fechaFin: normalizeDay(dFin),
          changedById: req.auth!.sub
        }
      });
    }

    // Al registrar la fecha fin por primera vez, si la orden quedó pausada por una solicitud de CDS
    // nuevos y no hay otras novedades ni solicitudes abiertas, vuelve al estado que tenía antes.
    let ordenReanudada = false;
    if (order && solicitud.fechaFinNovedad == null) {
      const actual = await prisma.workOrder.findUnique({ where: { id: order.id }, select: { status: true } });
      if (actual?.status === "ON_HOLD") {
        const [novedadesAbiertas, otrasSolicitudes] = await Promise.all([
          prisma.novedad.count({ where: { workOrderId: order.id, fechaFin: null } }),
          prisma.solCdsNuevo.count({ where: { ot: solicitud.ot, fechaFinNovedad: null, NOT: { id } } })
        ]);
        if (novedadesAbiertas === 0 && otrasSolicitudes === 0) {
          const pausa = await prisma.workOrderHistory.findFirst({
            where: {
              workOrderId: order.id,
              toStatus: "ON_HOLD",
              fromStatus: { not: null },
              note: { contains: "orden pausada hasta registrar la fecha fin" }
            },
            orderBy: { changedAt: "desc" },
            select: { fromStatus: true }
          });
          if (pausa?.fromStatus && pausa.fromStatus !== "ON_HOLD") {
            await prisma.workOrder.update({ select: { id: true },
              where: { id: order.id },
              data: { status: pausa.fromStatus, lastStatusChangeAt: new Date() }
            });
            await prisma.workOrderHistory.create({ select: { id: true },
              data: {
                workOrderId: order.id,
                fromStatus: "ON_HOLD",
                toStatus: pausa.fromStatus,
                note: `Novedad ${solicitud.registro} - OT ${solicitud.ot}: orden reanudada al registrar la fecha fin`,
                changedById: req.auth!.sub
              }
            });
            ordenReanudada = true;
          }
        }
      }
    }

    res.json({ ...updated, dias, orderFound: !!order, ordenReanudada });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "UNKNOWN";
    res.status(500).json({ error: "INTERNAL_ERROR", details: msg });
  }
});
