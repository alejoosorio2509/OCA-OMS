import type { Request, Response } from "express";
import * as XLSX from "xlsx";
import type { WorkOrderStatus } from "@prisma/client";
import { prisma } from "../prisma.js";
import { loadEnrichedOrdersForReport, normalizeBogotaDay } from "./workOrders.js";

// INFORME DE EXCLUSIÓN POR TIEMPOS (Excel)
// Reemplaza al export plano de historial. Criterio acordado:
//   - Excluyen tiempo las NOVEDADES y las solicitudes de SOL. CDS NUEVOS (cerradas, con fecha fin).
//   - Filtro del rango por FECHA DE ASIGNACIÓN de la orden.
// Importante: el sistema YA descuenta esos días al cerrarlos (los suma a diasDescuento de la orden),
// así que los "Días gestión / Días pasados / Cumplimiento" de la pantalla de Órdenes ya son los valores
// CON exclusión. Este informe reconstruye los valores SIN exclusión sumando de vuelta esos días, y marca
// las órdenes que cumplen solo gracias a la exclusión.
// Hojas: Resumen por OT · Detalle exclusiones · Historial · Criterios.

const ESTADOS: Record<WorkOrderStatus, string> = {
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

// ---------- Fechas ----------
// Excel guarda fechas como número de días desde 1899-12-30. Se escriben en hora de Bogotá (UTC-5).
const BOGOTA_OFFSET_MS = 5 * 3600_000;
function excelSerial(d: Date) {
  return (d.getTime() - BOGOTA_OFFSET_MS) / 86400000 + 25569;
}
const FMT_FECHA = "dd/mm/yyyy";
const FMT_FECHA_HORA = "dd/mm/yyyy hh:mm";

type Celda = string | number | null | undefined | { fecha: Date | null | undefined; hora?: boolean };

function fecha(d: Date | string | null | undefined, hora = false): Celda {
  if (!d) return null;
  // Fecha sin hora ("2026-12-07"): es ese día en Bogotá, sin correr por zona horaria.
  const soloFecha = typeof d === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(d.trim()) : null;
  if (soloFecha) {
    return { fecha: new Date(Date.UTC(+soloFecha[1], +soloFecha[2] - 1, +soloFecha[3], 5, 0, 0)), hora: false };
  }
  const v = d instanceof Date ? d : new Date(d);
  return Number.isNaN(v.getTime()) ? String(d) : { fecha: v, hora };
}

// OT numérica como número (para cruzar con BUSCARV/BUSCARX contra otros archivos); si no, como texto.
function ot(code: string | null | undefined): Celda {
  if (!code) return "";
  return /^[1-9]\d{0,14}$/.test(code) ? Number(code) : code;
}

function hoja(encabezados: string[], filas: Celda[][], anchos: number[]) {
  const ws: XLSX.WorkSheet = {};
  const put = (r: number, c: number, v: Celda) => {
    const ref = XLSX.utils.encode_cell({ r, c });
    if (v === null || v === undefined || v === "") return;
    if (typeof v === "object") {
      if (!v.fecha) return;
      ws[ref] = { t: "n", v: excelSerial(v.fecha), z: v.hora ? FMT_FECHA_HORA : FMT_FECHA };
    } else if (typeof v === "number") {
      ws[ref] = { t: "n", v };
    } else {
      ws[ref] = { t: "s", v };
    }
  };
  encabezados.forEach((h, c) => put(0, c, h));
  filas.forEach((fila, r) => fila.forEach((v, c) => put(r + 1, c, v)));
  const lastRow = Math.max(filas.length, 1);
  const ref = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: lastRow, c: encabezados.length - 1 } });
  ws["!ref"] = ref;
  ws["!autofilter"] = { ref };
  ws["!cols"] = anchos.map((w) => ({ wch: w }));
  return ws;
}

// ---------- Exclusiones (novedades y Sol. CDS Nuevos) ----------
type Exclusion = {
  tipo: "Novedad" | "Sol. CDS Nuevos";
  descripcion: string;
  detalle: string;
  inicio: Date;
  fin: Date | null;
  registrada: Date;
  diasSistema: number; // lo que el sistema descontó al cerrarla
  diasEfectivos: number; // referencia: dentro de la gestión y sin contar dos veces los cruces
  observacion: string;
};

// Calcula, para una orden, lo que descontó el sistema por cada exclusión y lo marca para revisión:
//   - Novedad cerrada: Fin(fecha fin) - Inicio(fecha inicio) con el calendario (igual que al cerrarla).
//   - Sol. CDS cerrada: los días que guardó el sistema al registrar la fecha fin.
//   - Abiertas: todavía no descuentan.
// "Días efectivos" (referencia): solo la parte dentro de la gestión y sin repetir días que se cruzan.
function calcularExclusiones(
  lista: Omit<Exclusion, "diasEfectivos" | "observacion">[],
  ventana: { desde: number | undefined; hasta: number | undefined },
  inicioMap: Map<string, number>,
  finMap: Map<string, number>
): { detalle: Exclusion[]; totalSistema: number; totalNovedades: number; totalSolCds: number; totalEfectivo: number } {
  const detalle: Exclusion[] = [];
  const intervalos: { ini: number; fin: number; e: Exclusion }[] = [];
  for (const item of lista) {
    const e: Exclusion = { ...item, diasEfectivos: 0, observacion: "" };
    detalle.push(e);
    if (!item.fin) {
      e.observacion = "Abierta: el sistema aún no la descuenta";
      continue;
    }
    if (e.diasSistema <= 0) {
      e.observacion = "No descontó días";
      continue;
    }
    const ini = inicioMap.get(normalizeBogotaDay(item.inicio));
    const fin = finMap.get(normalizeBogotaDay(item.fin));
    if (ini === undefined || fin === undefined || ventana.desde === undefined || ventana.hasta === undefined) {
      e.observacion = "Descontada (no se pudo ubicar en el calendario para revisar cruces)";
      continue;
    }
    const a = Math.max(ini, ventana.desde);
    const b = Math.min(fin, ventana.hasta);
    if (b <= a) {
      e.observacion = "Revisar: fuera del periodo de gestión de la orden, pero el sistema la descontó";
      continue;
    }
    if (a !== ini || b !== fin) e.observacion = "Revisar: parte queda fuera del periodo de gestión";
    intervalos.push({ ini: a, fin: b, e });
  }
  intervalos.sort((x, y) => x.ini - y.ini || x.fin - y.fin);
  let cubiertoHasta = -Infinity;
  let totalEfectivo = 0;
  for (const it of intervalos) {
    const desde = Math.max(it.ini, cubiertoHasta);
    const aporte = Math.max(0, it.fin - desde);
    if (aporte < it.fin - it.ini) {
      const msg = "Revisar: se cruza con otra exclusión (esos días el sistema los descontó dos veces)";
      it.e.observacion = it.e.observacion ? `${it.e.observacion}; ${msg}` : msg;
    }
    it.e.diasEfectivos = aporte;
    totalEfectivo += aporte;
    cubiertoHasta = Math.max(cubiertoHasta, it.fin);
  }
  for (const e of detalle) if (!e.observacion) e.observacion = "Descontada";
  const suma = (t: Exclusion["tipo"]) => detalle.filter((e) => e.tipo === t).reduce((acc, e) => acc + e.diasSistema, 0);
  const totalNovedades = suma("Novedad");
  const totalSolCds = suma("Sol. CDS Nuevos");
  return { detalle, totalSistema: totalNovedades + totalSolCds, totalNovedades, totalSolCds, totalEfectivo };
}

function toDateStartBogota(value: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 5, 0, 0)) : null;
}
function toDateEndBogota(value: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + 1, 4, 59, 59, 999)) : null;
}

export async function informeExclusionHandler(req: Request, res: Response) {
  const dateStart = typeof req.query.dateStart === "string" ? req.query.dateStart : "";
  const dateEnd = typeof req.query.dateEnd === "string" ? req.query.dateEnd : "";
  const start = dateStart ? toDateStartBogota(dateStart) : null;
  const end = dateEnd ? toDateEndBogota(dateEnd) : null;
  if ((dateStart && !start) || (dateEnd && !end)) {
    res.status(400).json({ error: "INVALID_QUERY" });
    return;
  }

  const { items, maps } = await loadEnrichedOrdersForReport({
    ...(start || end ? { assignedAt: { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) } } : {})
  });
  const { inicioMap, finMap, maxFinNumber } = maps;

  // Novedades, Sol. CDS Nuevos e historial de esas órdenes (por grupos para no armar consultas gigantes).
  const novedades: { workOrderId: string; fechaInicio: Date; fechaFin: Date | null; descripcion: string; detalle: string; createdAt: Date }[] = [];
  const solicitudes: {
    ot: string;
    registro: string;
    cd: string;
    tipoOrden: string;
    incremento: string;
    createdAt: Date;
    fechaFinNovedad: Date | null;
    diasDescontados: number;
  }[] = [];
  const historial: {
    workOrderId: string;
    changedAt: Date;
    fromStatus: WorkOrderStatus | null;
    toStatus: WorkOrderStatus;
    note: string | null;
    noteDetail: string | null;
    fechaInicio: string | null;
    fechaFin: string | null;
    changedBy: { name: string } | null;
  }[] = [];
  for (let i = 0; i < items.length; i += 1000) {
    const group = items.slice(i, i + 1000);
    const ids = group.map((o) => o.id);
    const codes = group.map((o) => o.code);
    const [n, sc, h] = await Promise.all([
      prisma.novedad.findMany({
        where: { workOrderId: { in: ids } },
        orderBy: [{ fechaInicio: "asc" }],
        select: { workOrderId: true, fechaInicio: true, fechaFin: true, descripcion: true, detalle: true, createdAt: true }
      }),
      prisma.solCdsNuevo.findMany({
        where: { ot: { in: codes } },
        orderBy: [{ createdAt: "asc" }],
        select: {
          ot: true,
          registro: true,
          cd: true,
          tipoOrden: true,
          incremento: true,
          createdAt: true,
          fechaFinNovedad: true,
          diasDescontados: true
        }
      }),
      prisma.workOrderHistory.findMany({
        where: { workOrderId: { in: ids } },
        orderBy: [{ changedAt: "asc" }],
        select: {
          workOrderId: true,
          changedAt: true,
          fromStatus: true,
          toStatus: true,
          note: true,
          noteDetail: true,
          fechaInicio: true,
          fechaFin: true,
          changedBy: { select: { name: true } }
        }
      })
    ]);
    novedades.push(...n);
    solicitudes.push(...sc);
    historial.push(...h);
  }

  const novPorOrden = new Map<string, typeof novedades>();
  for (const n of novedades) {
    const list = novPorOrden.get(n.workOrderId) ?? [];
    list.push(n);
    novPorOrden.set(n.workOrderId, list);
  }
  const solPorOt = new Map<string, typeof solicitudes>();
  for (const sc of solicitudes) {
    const list = solPorOt.get(sc.ot) ?? [];
    list.push(sc);
    solPorOt.set(sc.ot, list);
  }

  const hoyFin = finMap.get(normalizeBogotaDay(new Date())) ?? maxFinNumber;
  const ordenPorId = new Map(items.map((o) => [o.id, o]));

  const filasResumen: Celda[][] = [];
  const filasDetalle: Celda[][] = [];
  let excluibles = 0;

  for (const o of items) {
    const desde = o.assignedAt ? inicioMap.get(normalizeBogotaDay(new Date(o.assignedAt))) : undefined;
    const hasta = o.gestionAt ? finMap.get(normalizeBogotaDay(new Date(o.gestionAt))) : hoyFin;

    const lista: Omit<Exclusion, "diasEfectivos" | "observacion">[] = [];
    for (const n of novPorOrden.get(o.id) ?? []) {
      let dias = 0;
      if (n.fechaFin) {
        const ini = inicioMap.get(normalizeBogotaDay(n.fechaInicio));
        const fin = finMap.get(normalizeBogotaDay(n.fechaFin));
        if (ini !== undefined && fin !== undefined) dias = Math.max(0, fin - ini);
      }
      lista.push({
        tipo: "Novedad",
        descripcion: n.descripcion,
        detalle: n.detalle,
        inicio: n.fechaInicio,
        fin: n.fechaFin,
        registrada: n.createdAt,
        diasSistema: dias
      });
    }
    for (const sc of solPorOt.get(o.code) ?? []) {
      lista.push({
        tipo: "Sol. CDS Nuevos",
        descripcion: `Solicitud ${sc.registro}`,
        detalle: [sc.tipoOrden, sc.cd ? `CD ${sc.cd}` : "", sc.incremento].filter(Boolean).join(" · "),
        inicio: sc.createdAt,
        fin: sc.fechaFinNovedad,
        registrada: sc.createdAt,
        diasSistema: sc.fechaFinNovedad ? Math.max(0, sc.diasDescontados) : 0
      });
    }
    lista.sort((a, b) => a.inicio.getTime() - b.inicio.getTime());
    const ex = calcularExclusiones(lista, { desde, hasta }, inicioMap, finMap);

    // Valores del sistema = CON exclusión. Sin exclusión = sumando de vuelta los días excluidos.
    const diasPasadosSin = o.diasPasados == null ? null : o.diasPasados - ex.totalSistema;
    const cumpleSin =
      o.status === "EXCLUDED" ? "Cumple" : diasPasadosSin == null ? "" : diasPasadosSin >= 0 ? "Cumple" : "No cumple";
    const diasGestionSin =
      o.ansOportunidad != null && diasPasadosSin != null
        ? Math.max(0, o.ansOportunidad - diasPasadosSin)
        : o.diasGestion == null
          ? null
          : o.diasGestion + ex.totalSistema;
    const excluible = cumpleSin === "No cumple" && o.cumplimiento === "Cumple";
    if (excluible) excluibles++;

    filasResumen.push([
      ot(o.code),
      ESTADOS[o.status] ?? o.status,
      o.estadoSecundario ?? "",
      o.gestorNombre ?? "",
      o.tipoIncremento ?? "",
      o.oportunidad ?? "",
      o.ansOportunidad ?? null,
      fecha(o.assignedAt, true),
      fecha(o.gestionAt, true),
      o.gestionAt ? null : fecha(o.fechaTentativaGestion),
      lista.filter((e) => e.tipo === "Novedad").length,
      lista.filter((e) => e.tipo === "Sol. CDS Nuevos").length,
      ex.totalNovedades,
      ex.totalSolCds,
      ex.totalSistema,
      ex.totalEfectivo,
      diasGestionSin,
      o.diasGestion ?? null,
      diasPasadosSin,
      o.diasPasados ?? null,
      cumpleSin,
      o.cumplimiento ?? "",
      excluible ? "Sí" : "No",
      o.diasEnel ?? 0,
      o.baremoAnsCalc == null ? 0 : Math.round(o.baremoAnsCalc)
    ]);

    for (const e of ex.detalle) {
      filasDetalle.push([
        ot(o.code),
        ESTADOS[o.status] ?? o.status,
        o.gestorNombre ?? "",
        e.tipo,
        e.descripcion,
        e.detalle,
        fecha(e.inicio),
        fecha(e.fin),
        e.fin ? "Cerrada" : "Abierta",
        e.diasSistema,
        e.diasEfectivos,
        e.observacion,
        fecha(e.registrada, true)
      ]);
    }
  }

  const filasHistorial: Celda[][] = historial.map((h) => {
    const o = ordenPorId.get(h.workOrderId);
    return [
      ot(o?.code),
      fecha(h.changedAt, true),
      h.fromStatus ? ESTADOS[h.fromStatus] ?? h.fromStatus : "",
      ESTADOS[h.toStatus] ?? h.toStatus,
      h.note ?? "",
      h.noteDetail ?? "",
      fecha(h.fechaInicio),
      fecha(h.fechaFin),
      h.changedBy?.name ?? ""
    ];
  });

  const rango = dateStart || dateEnd ? `${dateStart || "inicio"} a ${dateEnd || "hoy"}` : "todas las órdenes";
  const criterios: Celda[][] = [
    ["Informe", "Exclusión de órdenes por tiempos"],
    ["Generado", fecha(new Date(), true)],
    ["Filtro", `Fecha de asignación: ${rango}`],
    ["Órdenes", items.length],
    ["Órdenes excluibles por tiempos", excluibles],
    ["", ""],
    ["Qué excluye tiempo", "Las novedades y las solicitudes de Sol. CDS Nuevos, cuando ya tienen fecha fin."],
    [
      "Cómo las aplica el sistema",
      "Al registrar la fecha fin, el sistema suma esos días al descuento de la orden. Por eso los valores '(sistema)' de este informe y de la pantalla de Órdenes ya son CON exclusión."
    ],
    ["Días de una novedad", "Número 'Fin' de la fecha fin menos número 'Inicio' de la fecha inicio en el calendario cargado (igual que al cerrarla)."],
    ["Días de una Sol. CDS Nuevos", "Los días que guardó el sistema al registrar la fecha fin (desde la fecha de registro de la solicitud)."],
    ["Abiertas", "Una novedad o solicitud sin fecha fin todavía no descuenta días."],
    ["Sin exclusión", "Días gestión y días pasados recalculados sumando de vuelta los días excluidos (novedades + Sol. CDS)."],
    [
      "Excluible por tiempos",
      "Sí = la orden NO cumpliría sin las exclusiones, pero SÍ cumple con ellas (cumplimiento del sistema)."
    ],
    [
      "Días sin cruces (referencia)",
      "Parte de las exclusiones que cae dentro del periodo de gestión, sin repetir días que se cruzan. Si es menor que el total excluido, revise las filas marcadas 'Revisar' en el detalle."
    ],
    ["Otros descuentos", "Devoluciones, recorridos ENEL y actividades baremo siguen descontados en ambos casos (no son parte de este informe)."]
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    hoja(
      [
        "OT",
        "Estado",
        "Estado secundario",
        "Gestor",
        "Tipo incremento",
        "Oportunidad",
        "ANS (días)",
        "Fecha asignación",
        "Fecha gestión",
        "Fecha tentativa gestión",
        "N° novedades",
        "N° Sol. CDS Nuevos",
        "Días excluidos novedades",
        "Días excluidos Sol. CDS",
        "Total días excluidos",
        "Días excluidos sin cruces (referencia)",
        "Días gestión sin exclusión",
        "Días gestión (sistema)",
        "Días pasados sin exclusión",
        "Días pasados (sistema)",
        "Cumplimiento sin exclusión",
        "Cumplimiento (sistema)",
        "Excluible por tiempos",
        "Días ENEL (descontados)",
        "Días baremo (descontados)"
      ],
      filasResumen,
      [14, 14, 16, 26, 16, 22, 10, 17, 17, 14, 11, 12, 12, 12, 12, 14, 13, 12, 13, 12, 14, 14, 12, 12, 12]
    ),
    "Resumen por OT"
  );
  XLSX.utils.book_append_sheet(
    wb,
    hoja(
      [
        "OT",
        "Estado OT",
        "Gestor",
        "Tipo",
        "Descripción",
        "Detalle",
        "Fecha inicio",
        "Fecha fin",
        "Estado",
        "Días que descontó el sistema",
        "Días sin cruces (referencia)",
        "Observación",
        "Registrada"
      ],
      filasDetalle,
      [14, 14, 26, 16, 30, 40, 12, 12, 10, 14, 14, 60, 17]
    ),
    "Detalle exclusiones"
  );
  XLSX.utils.book_append_sheet(
    wb,
    hoja(
      ["OT", "Fecha cambio", "Desde", "Hacia", "Nota", "Detalle", "Fecha inicio", "Fecha fin", "Usuario"],
      filasHistorial,
      [14, 17, 14, 14, 45, 40, 12, 12, 24]
    ),
    "Historial"
  );
  const wsCriterios = hoja(["Concepto", "Descripción"], criterios, [30, 120]);
  delete wsCriterios["!autofilter"];
  XLSX.utils.book_append_sheet(wb, wsCriterios, "Criterios");

  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer;
  const nombre = `informe_exclusion_tiempos_${dateStart || "inicio"}_${dateEnd || "hoy"}.xlsx`;
  res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("content-disposition", `attachment; filename="${nombre}"`);
  res.send(buffer);
}
