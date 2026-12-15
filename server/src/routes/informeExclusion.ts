import type { Request, Response } from "express";
import * as XLSX from "xlsx";
import type { WorkOrderStatus } from "@prisma/client";
import { prisma } from "../prisma.js";
import { loadEnrichedOrdersForReport, normalizeBogotaDay } from "./workOrders.js";

// INFORME DE EXCLUSIÓN POR TIEMPOS (Excel)
// Reemplaza al export plano de historial. Criterio acordado:
//   - Solo las NOVEDADES (con fecha inicio y fecha fin) excluyen tiempo.
//   - Filtro del rango por FECHA DE ASIGNACIÓN de la orden.
//   - Días gestión, días pasados y cumplimiento "del sistema" son exactamente los de la pantalla de Órdenes
//     (ya incluyen los descuentos de devoluciones, recorridos ENEL y actividades baremo).
// Hojas: Resumen por OT · Detalle novedades · Historial · Criterios.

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

// ---------- Días excluidos por novedades ----------
type NovedadRow = {
  id: string;
  workOrderId: string;
  fechaInicio: Date;
  fechaFin: Date | null;
  descripcion: string;
  detalle: string;
  createdAt: Date;
};

type DetalleNovedad = {
  nov: NovedadRow;
  diasNovedad: number | null; // Fin(fecha fin) - Inicio(fecha inicio), igual que la pantalla de Órdenes
  diasExcluye: number; // dentro de la gestión y sin contar dos veces los días que se cruzan
  observacion: string;
};

// Calcula, para una orden, cuántos días excluye cada novedad:
//   - Se usa el mismo calendario que el sistema (número "Inicio" para la fecha inicio y "Fin" para la fecha fin).
//   - Solo cuenta lo que cae entre la asignación y la gestión (o hoy si aún no se gestiona).
//   - Si dos novedades se cruzan, los días comunes se cuentan una sola vez.
//   - Las novedades abiertas (sin fecha fin) no excluyen, igual que en el sistema.
function calcularNovedades(
  novedades: NovedadRow[],
  ventana: { desde: number | undefined; hasta: number | undefined },
  inicioMap: Map<string, number>,
  finMap: Map<string, number>
): { detalle: DetalleNovedad[]; total: number } {
  const detalle: DetalleNovedad[] = [];
  const intervalos: { ini: number; fin: number; d: DetalleNovedad }[] = [];

  for (const nov of novedades) {
    const ini = inicioMap.get(normalizeBogotaDay(nov.fechaInicio));
    const fin = nov.fechaFin ? finMap.get(normalizeBogotaDay(nov.fechaFin)) : undefined;
    const d: DetalleNovedad = { nov, diasNovedad: null, diasExcluye: 0, observacion: "" };
    detalle.push(d);
    if (!nov.fechaFin) {
      d.observacion = "Abierta: no excluye hasta registrar la fecha fin";
      continue;
    }
    if (ini === undefined || fin === undefined) {
      d.observacion = "Fecha fuera del calendario cargado";
      continue;
    }
    d.diasNovedad = Math.max(0, fin - ini);
    if (d.diasNovedad === 0) {
      d.observacion = "Sin días hábiles de diferencia";
      continue;
    }
    if (ventana.desde === undefined || ventana.hasta === undefined) {
      d.observacion = "La orden no tiene fecha de asignación en el calendario";
      continue;
    }
    const a = Math.max(ini, ventana.desde);
    const b = Math.min(fin, ventana.hasta);
    if (b <= a) {
      d.observacion = "Fuera del periodo de gestión de la orden";
      continue;
    }
    if (a !== ini || b !== fin) d.observacion = "Recortada al periodo de gestión";
    intervalos.push({ ini: a, fin: b, d });
  }

  // Unión de intervalos: cada novedad aporta solo los días que no aportó una anterior.
  intervalos.sort((x, y) => x.ini - y.ini || x.fin - y.fin);
  let cubiertoHasta = -Infinity;
  let total = 0;
  for (const it of intervalos) {
    const desde = Math.max(it.ini, cubiertoHasta);
    const aporte = Math.max(0, it.fin - desde);
    if (aporte < it.fin - it.ini) {
      it.d.observacion = it.d.observacion ? `${it.d.observacion}; se cruza con otra novedad` : "Se cruza con otra novedad";
    }
    it.d.diasExcluye = aporte;
    total += aporte;
    cubiertoHasta = Math.max(cubiertoHasta, it.fin);
  }
  for (const d of detalle) if (!d.observacion) d.observacion = "Excluye completa";
  return { detalle, total };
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
  const ids = items.map((o) => o.id);

  // Novedades e historial de esas órdenes (por grupos para no armar consultas gigantes).
  const novedades: NovedadRow[] = [];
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
  for (let i = 0; i < ids.length; i += 1000) {
    const group = ids.slice(i, i + 1000);
    const [n, h] = await Promise.all([
      prisma.novedad.findMany({
        where: { workOrderId: { in: group } },
        orderBy: [{ fechaInicio: "asc" }],
        select: { id: true, workOrderId: true, fechaInicio: true, fechaFin: true, descripcion: true, detalle: true, createdAt: true }
      }),
      prisma.workOrderHistory.findMany({
        where: { workOrderId: { in: group } },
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
    historial.push(...h);
  }

  const novPorOrden = new Map<string, NovedadRow[]>();
  for (const n of novedades) {
    const list = novPorOrden.get(n.workOrderId) ?? [];
    list.push(n);
    novPorOrden.set(n.workOrderId, list);
  }

  const { inicioMap, finMap, maxFinNumber } = maps;
  const hoyFin = finMap.get(normalizeBogotaDay(new Date())) ?? maxFinNumber;
  const ordenPorId = new Map(items.map((o) => [o.id, o]));

  const filasResumen: Celda[][] = [];
  const filasDetalle: Celda[][] = [];
  let excluibles = 0;

  for (const o of items) {
    const desde = o.assignedAt ? inicioMap.get(normalizeBogotaDay(new Date(o.assignedAt))) : undefined;
    const hasta = o.gestionAt ? finMap.get(normalizeBogotaDay(new Date(o.gestionAt))) : hoyFin;
    const { detalle, total } = calcularNovedades(novPorOrden.get(o.id) ?? [], { desde, hasta }, inicioMap, finMap);

    const diasPasadosCon = o.diasPasados == null ? null : o.diasPasados + total;
    const cumpleCon =
      o.status === "EXCLUDED" ? "Cumple" : diasPasadosCon == null ? "" : diasPasadosCon >= 0 ? "Cumple" : "No cumple";
    const diasNetos = o.diasGestion == null ? null : Math.max(0, o.diasGestion - total);
    const excluible = o.cumplimiento === "No cumple" && cumpleCon === "Cumple";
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
      o.diasGestion ?? null,
      o.diasPasados ?? null,
      o.cumplimiento ?? "",
      detalle.length,
      total,
      diasNetos,
      diasPasadosCon,
      cumpleCon,
      excluible ? "Sí" : "No",
      o.diasDevoluciones ?? 0,
      o.diasEnel ?? 0,
      o.baremoAnsCalc == null ? 0 : Math.round(o.baremoAnsCalc)
    ]);

    for (const d of detalle) {
      filasDetalle.push([
        ot(o.code),
        ESTADOS[o.status] ?? o.status,
        o.gestorNombre ?? "",
        d.nov.descripcion,
        d.nov.detalle,
        fecha(d.nov.fechaInicio),
        fecha(d.nov.fechaFin),
        d.nov.fechaFin ? "Cerrada" : "Abierta",
        d.diasNovedad,
        d.diasExcluye,
        d.observacion,
        fecha(d.nov.createdAt, true)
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

  const rango =
    dateStart || dateEnd ? `${dateStart || "inicio"} a ${dateEnd || "hoy"}` : "todas las órdenes";
  const criterios: Celda[][] = [
    ["Informe", "Exclusión de órdenes por tiempos"],
    ["Generado", fecha(new Date(), true)],
    ["Filtro", `Fecha de asignación: ${rango}`],
    ["Órdenes", items.length],
    ["Órdenes excluibles por tiempos", excluibles],
    ["", ""],
    ["Qué excluye tiempo", "Solo las novedades con fecha inicio y fecha fin."],
    ["Días de una novedad", "Se cuentan con el calendario cargado: número 'Fin' de la fecha fin menos número 'Inicio' de la fecha inicio (igual que la pantalla de Órdenes)."],
    ["Días que excluye", "Solo la parte de la novedad que cae entre la asignación y la gestión (o hoy si no se ha gestionado). Si dos novedades se cruzan, esos días cuentan una sola vez."],
    ["Novedades abiertas", "No excluyen tiempo hasta que se registre la fecha fin."],
    ["Valores del sistema", "Días gestión, días pasados y cumplimiento son los mismos de la pantalla de Órdenes; ya descuentan devoluciones, recorridos ENEL y actividades baremo (columnas informativas al final del resumen)."],
    ["Días gestión netos", "Días gestión del sistema menos días excluidos por novedades (mínimo 0)."],
    ["Días pasados con exclusión", "Días pasados del sistema más días excluidos. Positivo o cero = a tiempo."],
    ["Excluible por tiempos", "Sí = la orden NO cumple según el sistema, pero SÍ cumple al excluir los días de novedades."]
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
        "Días gestión (sistema)",
        "Días pasados (sistema)",
        "Cumplimiento (sistema)",
        "N° novedades",
        "Días excluidos por novedades",
        "Días gestión netos",
        "Días pasados con exclusión",
        "Cumplimiento con exclusión",
        "Excluible por tiempos",
        "Días devoluciones (ya descontados)",
        "Días ENEL (ya descontados)",
        "Días baremo (ya descontados)"
      ],
      filasResumen,
      [14, 14, 16, 26, 16, 22, 10, 17, 17, 14, 12, 12, 14, 11, 14, 12, 14, 16, 12, 14, 12, 12]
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
        "Novedad",
        "Detalle",
        "Fecha inicio",
        "Fecha fin",
        "Estado novedad",
        "Días novedad",
        "Días que excluye",
        "Observación",
        "Registrada"
      ],
      filasDetalle,
      [14, 14, 26, 30, 40, 12, 12, 12, 10, 12, 42, 17]
    ),
    "Detalle novedades"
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
  const wsCriterios = XLSX.utils.aoa_to_sheet([]);
  Object.assign(wsCriterios, hoja(["Concepto", "Descripción"], criterios, [30, 120]));
  delete wsCriterios["!autofilter"];
  XLSX.utils.book_append_sheet(wb, wsCriterios, "Criterios");

  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer;
  const nombre = `informe_exclusion_tiempos_${dateStart || "inicio"}_${dateEnd || "hoy"}.xlsx`;
  res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("content-disposition", `attachment; filename="${nombre}"`);
  res.send(buffer);
}
