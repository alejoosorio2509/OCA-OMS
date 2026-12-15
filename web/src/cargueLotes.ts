import * as XLSX from "xlsx";

// CARGUE POR LOTES: el navegador lee el archivo completo (CSV o Excel) y lo parte en archivos
// pequeños con el MISMO encabezado, para que el servidor (Render gratis, 512 MB) nunca tenga
// que abrir el archivo enorme. Cada lote se lee en el servidor igual que el archivo original.
// Regla clave: todas las filas de una misma orden quedan en el mismo lote.

export type TipoLotes = "ACTUALIZACION" | "DEVOLUCIONES" | "ACTIVIDADES_BAREMO" | "RECORRIDO_INCREMENTOS";

export const TIPOS_LOTES = new Set<string>(["ACTUALIZACION", "DEVOLUCIONES", "ACTIVIDADES_BAREMO", "RECORRIDO_INCREMENTOS"]);

// Filas por lote. Devoluciones hace varias consultas por fila, por eso va en lotes más pequeños.
const FILAS_POR_LOTE: Record<TipoLotes, number> = {
  ACTUALIZACION: 2000,
  DEVOLUCIONES: 300,
  ACTIVIDADES_BAREMO: 1500,
  RECORRIDO_INCREMENTOS: 2000
};

// Columna de la orden en cada cargue (en el mismo orden de prioridad que usa el servidor).
const COLUMNA_ORDEN: Record<TipoLotes, string[]> = {
  ACTUALIZACION: ["orden de trabajo", "orden"],
  DEVOLUCIONES: ["orden trabajo", "orden de trabajo", "orden"],
  ACTIVIDADES_BAREMO: ["codigo"],
  RECORRIDO_INCREMENTOS: ["orden de trabajo", "orden"]
};

export type LotesPreparados = {
  totalFilas: number;
  totalLotes: number;
  /** Arma el archivo del lote i (se genera al momento de enviarlo, para no ocupar memoria). */
  archivoLote: (i: number) => File;
  filasLote: (i: number) => number;
  /** Todas las órdenes del archivo (para la limpieza de faltantes en Actualización). */
  codigos: string[];
  columnaOrdenEncontrada: boolean;
};

function normalizar(s: string) {
  return s
    .split("\u0000")
    .join("")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ");
}

// Igual que el servidor: arregla textos tipo "CÃ³digo" (UTF-8 leído como Latin-1).
function repararMojibake(text: string) {
  return text.replace(/[Â-Ã][\u0080-¿]/g, (seq) => {
    try {
      const bytes = Uint8Array.from(seq, (c) => c.charCodeAt(0));
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return decoded;
    } catch {
      return seq;
    }
  });
}

function indiceColumnaOrden(encabezados: string[], tipo: TipoLotes) {
  const norm = encabezados.map((h) => normalizar(repararMojibake(h)));
  for (const nombre of COLUMNA_ORDEN[tipo]) {
    const i = norm.indexOf(nombre);
    if (i >= 0) return i;
  }
  return -1;
}

// Reparte las filas en lotes de tamaño parecido:
//   1) junta todas las filas de cada orden (en el orden en que vienen en el archivo),
//   2) llena cada lote con órdenes completas hasta el tamaño indicado.
// Una orden con más filas que el tamaño del lote va sola en su propio lote.
function agrupar(codigosPorFila: (string | null)[], tamano: number) {
  const grupos: number[][] = [];
  const grupoPorCodigo = new Map<string, number>();
  for (let fila = 0; fila < codigosPorFila.length; fila++) {
    const codigo = codigosPorFila[fila];
    const g = codigo ? grupoPorCodigo.get(codigo) : undefined;
    if (g !== undefined) {
      grupos[g].push(fila);
    } else {
      grupos.push([fila]);
      if (codigo) grupoPorCodigo.set(codigo, grupos.length - 1);
    }
  }
  const lotes: number[][] = [];
  let actual: number[] = [];
  for (const grupo of grupos) {
    if (actual.length > 0 && actual.length + grupo.length > tamano) {
      lotes.push(actual);
      actual = [];
    }
    actual.push(...grupo);
  }
  if (actual.length > 0) lotes.push(actual);
  return lotes;
}

function nombreBase(nombre: string) {
  return nombre.replace(/\.[^.]+$/, "") || "archivo";
}

// ---------- CSV ----------

function pareceUtf16(bytes: Uint8Array) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return true;
  const n = Math.min(bytes.length, 2000);
  if (!n) return false;
  let ceros = 0;
  for (let i = 0; i < n; i++) if (bytes[i] === 0) ceros++;
  return ceros / n > 0.2;
}

// Separa el texto en registros respetando comillas (un salto de línea dentro de comillas no corta).
function registrosCsv(texto: string, desde: number) {
  const out: string[] = [];
  let enComillas = false;
  let inicio = desde;
  for (let i = desde; i < texto.length; i++) {
    const ch = texto.charCodeAt(i);
    if (ch === 34) enComillas = !enComillas; // "
    else if (ch === 10 && !enComillas) {
      let fin = i;
      if (fin > inicio && texto.charCodeAt(fin - 1) === 13) fin--;
      out.push(texto.slice(inicio, fin));
      inicio = i + 1;
    }
  }
  if (inicio < texto.length) {
    let fin = texto.length;
    if (texto.charCodeAt(fin - 1) === 13) fin--;
    out.push(texto.slice(inicio, fin));
  }
  return out;
}

function camposCsv(registro: string, delimitador: string) {
  const out: string[] = [];
  let actual = "";
  let enComillas = false;
  for (let i = 0; i < registro.length; i++) {
    const ch = registro[i];
    if (enComillas) {
      if (ch === '"') {
        if (registro[i + 1] === '"') {
          actual += '"';
          i++;
        } else enComillas = false;
      } else actual += ch;
    } else if (ch === '"') enComillas = true;
    else if (registro.startsWith(delimitador, i)) {
      out.push(actual);
      actual = "";
      i += delimitador.length - 1;
    } else actual += ch;
  }
  out.push(actual);
  return out.map((c) => c.trim());
}

async function prepararCsv(file: File, tipo: TipoLotes): Promise<LotesPreparados> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Misma decodificación que el servidor: UTF-16 si lo parece; si no, UTF-8.
  let texto = new TextDecoder(pareceUtf16(bytes) ? "utf-16le" : "utf-8").decode(bytes);
  if (texto.charCodeAt(0) === 0xfeff) texto = texto.slice(1);

  // Preámbulo: la línea "sep=;" de Excel (si existe) + líneas vacías + encabezado.
  let pos = 0;
  let delimitador: string | null = null;
  const sep = /^sep=(.)\r?\n/i.exec(texto);
  if (sep) {
    delimitador = sep[1];
    pos = sep[0].length;
  }
  const regs = registrosCsv(texto, pos);
  let iEnc = regs.findIndex((r) => r.trim().length > 0);
  if (iEnc < 0) iEnc = 0;
  const encabezado = regs[iEnc] ?? "";
  if (!delimitador) {
    delimitador = ";";
    let mejor = 0;
    for (const c of [";", ",", "\t", "|"]) {
      const n = repararMojibake(encabezado).split(c).length - 1;
      if (n > mejor) {
        mejor = n;
        delimitador = c;
      }
    }
  }
  const preambulo = texto.slice(0, pos) + regs.slice(0, iEnc + 1).join("\n") + "\n";
  const filas = regs.slice(iEnc + 1).filter((r) => r.trim().length > 0);

  const iOrden = indiceColumnaOrden(camposCsv(encabezado, delimitador), tipo);
  const codigosPorFila = filas.map((r) => {
    if (iOrden < 0) return null;
    const v = camposCsv(r, delimitador!)[iOrden] ?? "";
    return v.split("\u0000").join("").trim() || null;
  });
  const lotes = agrupar(codigosPorFila, FILAS_POR_LOTE[tipo]);
  const base = nombreBase(file.name);

  return {
    totalFilas: filas.length,
    totalLotes: lotes.length,
    filasLote: (i) => lotes[i].length,
    archivoLote: (i) =>
      new File([preambulo + lotes[i].map((f) => filas[f]).join("\n") + "\n"], `${base}_lote${i + 1}.csv`, {
        type: "text/csv"
      }),
    codigos: [...new Set(codigosPorFila.filter((c): c is string => !!c))],
    columnaOrdenEncontrada: iOrden >= 0
  };
}

// ---------- Excel ----------

async function prepararExcel(file: File, tipo: TipoLotes): Promise<LotesPreparados> {
  const buffer = await file.arrayBuffer();
  // cellNF conserva el formato de cada celda (así el servidor sigue reconociendo las fechas).
  const wb = XLSX.read(buffer, { type: "array", cellNF: true, cellDates: false, cellFormula: false, cellHTML: false });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws || !ws["!ref"]) throw new Error("El archivo no tiene datos en la primera hoja.");
  const rango = XLSX.utils.decode_range(ws["!ref"]);
  const fecha1904 = !!wb.Workbook?.WBProps?.date1904;
  const columnas: number[] = [];
  for (let c = rango.s.c; c <= rango.e.c; c++) columnas.push(c);

  const celda = (r: number, c: number) => ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
  const encabezados = columnas.map((c) => {
    const cel = celda(rango.s.r, c);
    return cel ? XLSX.utils.format_cell(cel) : "";
  });
  const iOrden = indiceColumnaOrden(encabezados, tipo);

  // Filas con algún dato (las vacías el servidor también las salta).
  const filas: number[] = [];
  for (let r = rango.s.r + 1; r <= rango.e.r; r++) {
    if (columnas.some((c) => {
      const cel = celda(r, c);
      return cel && cel.v !== undefined && cel.v !== null && cel.v !== "";
    })) {
      filas.push(r);
    }
  }
  const codigosPorFila = filas.map((r) => {
    if (iOrden < 0) return null;
    const cel = celda(r, columnas[iOrden]);
    const v = cel?.v;
    return v === undefined || v === null ? null : String(v).trim() || null;
  });
  const lotes = agrupar(codigosPorFila, FILAS_POR_LOTE[tipo]);
  const base = nombreBase(file.name);

  // Copia solo lo necesario de cada celda: tipo, valor y formato.
  const copiar = (cel: XLSX.CellObject | undefined): XLSX.CellObject | undefined => {
    if (!cel || cel.t === "z") return undefined;
    const out: XLSX.CellObject = { t: cel.t, v: cel.v };
    if (cel.z !== undefined) out.z = cel.z;
    return out;
  };

  return {
    totalFilas: filas.length,
    totalLotes: lotes.length,
    filasLote: (i) => lotes[i].length,
    archivoLote: (i) => {
      const hoja: XLSX.WorkSheet = {};
      const filasLote = [rango.s.r, ...lotes[i].map((f) => filas[f])];
      filasLote.forEach((rOrig, rNuevo) => {
        columnas.forEach((c, cNuevo) => {
          const cel = copiar(celda(rOrig, c));
          if (cel) hoja[XLSX.utils.encode_cell({ r: rNuevo, c: cNuevo })] = cel;
        });
      });
      hoja["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: filasLote.length - 1, c: columnas.length - 1 } });
      const libro = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(libro, hoja, "Hoja1");
      // Excel de Mac puede usar el sistema de fechas 1904: se conserva para no correr las fechas.
      if (fecha1904) libro.Workbook = { ...(libro.Workbook ?? {}), WBProps: { ...(libro.Workbook?.WBProps ?? {}), date1904: true } };
      const datos = XLSX.write(libro, { bookType: "xlsx", type: "array", compression: true }) as ArrayBuffer;
      return new File([datos], `${base}_lote${i + 1}.xlsx`, {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      });
    },
    codigos: [...new Set(codigosPorFila.filter((c): c is string => !!c))],
    columnaOrdenEncontrada: iOrden >= 0
  };
}

export async function prepararLotes(file: File, tipo: TipoLotes): Promise<LotesPreparados> {
  const ext = file.name.trim().toLowerCase().split(".").pop();
  if (ext === "csv") return prepararCsv(file, tipo);
  if (ext === "xlsx" || ext === "xls") return prepararExcel(file, tipo);
  throw new Error("Formato no soportado. Use CSV o Excel (.xlsx, .xls).");
}
