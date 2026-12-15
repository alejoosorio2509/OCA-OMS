import type { Request, Response } from "express";
import * as XLSX from "xlsx";
import type { WorkOrderStatus } from "@prisma/client";
import { prisma } from "../prisma.js";
import { loadEnrichedOrdersForReport, normalizeBogotaDay } from "./workOrders.js";

// INFORME DE EXCLUSIÓN POR TIEMPOS (Excel)
// Criterio (simple, igual a lo que muestra el Historial de cada orden):
//   - Excluyen tiempo las filas del historial que tienen "Inicio novedad" y "Fin novedad":
//     novedades cerradas y solicitudes de Sol. CDS Nuevos cerradas.
//   - Los días de cada fila se calculan igual que la columna "Días" del Historial de la orden.
//   - Filtro del rango por FECHA DE ASIGNACIÓN de la orden.
// El sistema YA descuenta esos días de la orden, así que los valores "(sistema)" son CON exclusión.
// El informe muestra también los valores SIN exclusión y marca las órdenes que cumplen gracias a ella.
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

// ---------- Filas del historial que son exclusiones ----------
// Devoluciones, recorridos ENEL y actividades baremo también tienen fechas o días en el historial,
// pero no son parte de este informe (siguen descontados en ambos casos).
function esOtroDescuento(note: string, detail: string) {
  const n = note.toLowerCase();
  const d = detail.toLowerCase();
  return (
    n.includes("descuento por devoluci") ||
    n.includes("recorrido incrementos") ||
    d.includes("diasenel=") ||
    n.includes("actividades baremo") ||
    d.includes("actividades baremo")
  );
}

// Sol. CDS Nuevos registra en el historial "Novedad <registro> - OT <orden>".
function esSolCds(note: string) {
  return /^novedad\s+\S+\s+-\s+ot\s+/i.test(note.trim());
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
  const { inicioMap, finMap } = maps;

  // Historial de esas órdenes (por grupos para no armar consultas gigantes).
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
    const ids = items.slice(i, i + 1000).map((o) => o.id);
    const h = await prisma.workOrderHistory.findMany({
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
    });
    historial.push(...h);
  }

  // Días de una fila: igual que la columna "Días" del Historial de la orden.
  const normalizar = (v: string | null) => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : normalizeBogotaDay(d);
  };
  const diasFila = (fechaInicio: string | null, fechaFin: string | null) => {
    const ki = normalizar(fechaInicio);
    const kf = normalizar(fechaFin);
    const ini = ki ? inicioMap.get(ki) : undefined;
    const fin = kf ? finMap.get(kf) : undefined;
    return ini !== undefined && fin !== undefined ? fin - ini : null;
  };

  const exclusionesPorOrden = new Map<string, typeof historial>();
  for (const h of historial) {
    if (!h.fechaInicio || !h.fechaFin) continue;
    if (esOtroDescuento(h.note ?? "", h.noteDetail ?? "")) continue;
    const list = exclusionesPorOrden.get(h.workOrderId) ?? [];
    list.push(h);
    exclusionesPorOrden.set(h.workOrderId, list);
  }

  const ordenPorId = new Map(items.map((o) => [o.id, o]));
  const filasResumen: Celda[][] = [];
  const filasDetalle: Celda[][] = [];
  let excluibles = 0;

  for (const o of items) {
    const exclusiones = exclusionesPorOrden.get(o.id) ?? [];
    let total = 0;
    for (const h of exclusiones) {
      const dias = diasFila(h.fechaInicio, h.fechaFin);
      if (dias !== null) total += dias;
      filasDetalle.push([
        ot(o.code),
        ESTADOS[o.status] ?? o.status,
        o.gestorNombre ?? "",
        esSolCds(h.note ?? "") ? "Sol. CDS Nuevos" : "Novedad",
        fecha(h.changedAt, true),
        fecha(h.fechaInicio),
        fecha(h.fechaFin),
        dias,
        h.note ?? "",
        h.noteDetail ?? "",
        h.changedBy?.name ?? ""
      ]);
    }

    // Valores del sistema = CON exclusión. Sin exclusión = sumando de vuelta los días del historial.
    const diasPasadosSin = o.diasPasados == null ? null : o.diasPasados - total;
    const cumpleSin =
      o.status === "EXCLUDED" ? "Cumple" : diasPasadosSin == null ? "" : diasPasadosSin >= 0 ? "Cumple" : "No cumple";
    const diasGestionSin =
      o.ansOportunidad != null && diasPasadosSin != null
        ? Math.max(0, o.ansOportunidad - diasPasadosSin)
        : o.diasGestion == null
          ? null
          : o.diasGestion + total;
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
      exclusiones.length,
      total,
      diasGestionSin,
      o.diasGestion ?? null,
      diasPasadosSin,
      o.diasPasados ?? null,
      cumpleSin,
      o.cumplimiento ?? "",
      excluible ? "Sí" : "No"
    ]);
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
      diasFila(h.fechaInicio, h.fechaFin),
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
    [
      "Qué excluye tiempo",
      "Las filas del Historial de cada orden que tienen Inicio y Fin de novedad: novedades y solicitudes de Sol. CDS Nuevos ya cerradas."
    ],
    ["Días", "Los mismos de la columna 'Días' del Historial de la orden (calendario cargado: Fin de la fecha fin menos Inicio de la fecha inicio)."],
    [
      "Valores (sistema)",
      "Los de la pantalla de Órdenes. El sistema ya descontó estos días al cerrar cada novedad o solicitud, así que son valores CON exclusión."
    ],
    ["Sin exclusión", "Días gestión y días pasados sumando de vuelta los días excluidos."],
    ["Excluible por tiempos", "Sí = la orden NO cumpliría sin las exclusiones, pero SÍ cumple con ellas."],
    ["No incluidos", "Devoluciones, recorridos ENEL y actividades baremo siguen descontados en ambos casos."]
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
        "N° exclusiones",
        "Días excluidos",
        "Días gestión sin exclusión",
        "Días gestión (sistema)",
        "Días pasados sin exclusión",
        "Días pasados (sistema)",
        "Cumplimiento sin exclusión",
        "Cumplimiento (sistema)",
        "Excluible por tiempos"
      ],
      filasResumen,
      [14, 14, 16, 26, 16, 22, 10, 17, 17, 14, 11, 11, 13, 12, 13, 12, 14, 14, 12]
    ),
    "Resumen por OT"
  );
  XLSX.utils.book_append_sheet(
    wb,
    hoja(
      ["OT", "Estado OT", "Gestor", "Tipo", "Fecha registro", "Inicio novedad", "Fin novedad", "Días", "Descripción", "Detalle", "Por"],
      filasDetalle,
      [14, 14, 26, 16, 17, 13, 13, 8, 40, 50, 24]
    ),
    "Detalle exclusiones"
  );
  XLSX.utils.book_append_sheet(
    wb,
    hoja(
      ["OT", "Fecha registro", "Desde", "Hacia", "Descripción", "Detalle", "Inicio novedad", "Fin novedad", "Días", "Por"],
      filasHistorial,
      [14, 17, 14, 14, 40, 50, 13, 13, 8, 24]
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
