// Genera el Excel "REGISTRO FOTOGRÁFICO" a partir del formato original:
// una hoja por CD (la hoja se llama como el CD), con los datos y las 4 fotos en sus recuadros.
// Se arma en el navegador, sin librerías: el .xlsx es un ZIP de archivos XML.

import {
  CORE_XML,
  CUSTOM_XML,
  LOGO_ANCHOR_XML,
  LOGO_JPEG_BASE64,
  ROOT_RELS_XML,
  SHARED_STRINGS_XML,
  SHEET_XML,
  STYLES_XML,
  THEME_XML
} from "./registroFotograficoPlantilla";

export type XlsxImage = { bytes: Uint8Array; width: number; height: number };

export type RegistroHoja = {
  cd: string;
  responsables: string;
  orden: string;
  dd: string;
  mm: string;
  aa: string;
  direccion: string;
  barrio: string;
  finca: string;
  fotos: { imagen: XlsxImage; observaciones: string }[];
};

// ---------- Celdas del formato ----------
const CELDAS = {
  responsables: "L7",
  orden: "X7",
  dd: "AF7",
  mm: "AH7",
  aa: "AJ7",
  direccion: "B9",
  barrio: "R9",
  finca: "AC9"
} as const;

// Recuadros de foto (columnas B..V) y primera fila de las 15 líneas de observaciones (columna X).
const BLOQUES = [
  { filaFoto: 11, filaFinFoto: 26, primeraLineaObs: 12 },
  { filaFoto: 28, filaFinFoto: 43, primeraLineaObs: 29 },
  { filaFoto: 45, filaFinFoto: 60, primeraLineaObs: 46 },
  { filaFoto: 62, filaFinFoto: 77, primeraLineaObs: 63 }
];
export const LINEAS_OBSERVACIONES = 15;

// ---------- Medidas de la hoja (para ubicar las fotos) ----------
// Ancho en píxeles de cada columna (A, B, C, ...) y alto de fila en puntos, según la plantilla.
function anchosColumnas(): number[] {
  const px: number[] = [];
  const re = /<col min="(\d+)" max="(\d+)"[^>]*?width="([\d.]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(SHEET_XML))) {
    for (let c = Number(m[1]); c <= Number(m[2]); c++) px[c - 1] = Math.round(Number(m[3]) * 7);
  }
  for (let i = 0; i < 70; i++) if (px[i] === undefined) px[i] = 80;
  return px;
}
function altosFilas(): number[] {
  const pt: number[] = [];
  const re = /<row r="(\d+)"[^>]*?ht="([\d.]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(SHEET_XML))) pt[Number(m[1]) - 1] = Number(m[2]);
  for (let i = 0; i < 120; i++) if (pt[i] === undefined) pt[i] = 15;
  return pt;
}
const COL_PX = anchosColumnas();
const FILA_PX = altosFilas().map((p) => (p * 96) / 72);
const EMU_PX = 9525;

// Convierte una posición absoluta en píxeles a (celda, desplazamiento) como lo pide Excel.
function aCelda(medidas: number[], pos: number) {
  let i = 0;
  let acum = 0;
  while (i < medidas.length - 1 && acum + medidas[i] <= pos) {
    acum += medidas[i];
    i++;
  }
  return { idx: i, off: Math.round((pos - acum) * EMU_PX) };
}
const sumar = (medidas: number[], desde: number, hasta: number) => medidas.slice(desde, hasta).reduce((a, b) => a + b, 0);

// ---------- Texto ----------
// Anchos de Arial/Helvetica (1/1000) para WinAnsi 32..255, para cortar las observaciones en líneas.
const HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,761,556,556,222,556,333,1000,556,556,333,1000,667,333,1000,556,611,556,556,222,222,333,333,350,556,1000,333,1000,500,333,944,556,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500];

function anchoTexto(text: string, size: number) {
  let w = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 63;
    w += c >= 32 && c <= 255 ? (HELV[c - 32] ?? 556) : 556;
  }
  return (w * size) / 1000;
}

// Corta el texto en líneas que quepan en el ancho (respeta los saltos de línea escritos).
export function cortarEnLineas(text: string, size = 10, maxPt = 218): string[] {
  const lines: string[] = [];
  for (const para of text.replace(/\r/g, "").split("\n")) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      continue;
    }
    let cur = "";
    for (let word of words) {
      while (anchoTexto(word, size) > maxPt) {
        let i = word.length - 1;
        while (i > 1 && anchoTexto(word.slice(0, i), size) > maxPt) i--;
        if (cur) {
          lines.push(cur);
          cur = "";
        }
        lines.push(word.slice(0, i));
        word = word.slice(i);
      }
      const next = cur ? `${cur} ${word}` : word;
      if (anchoTexto(next, size) <= maxPt) cur = next;
      else {
        lines.push(cur);
        cur = word;
      }
    }
    lines.push(cur);
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const esc = (s: string) =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function ponerTexto(xml: string, ref: string, texto: string) {
  const re = new RegExp(`<c r="${ref}"( s="\\d+")?(?: t="\\w+")?\\s*(?:/>|>[\\s\\S]*?</c>)`);
  const m = re.exec(xml);
  if (!m) return xml;
  const s = m[1] ?? "";
  const nuevo = texto
    ? `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(texto)}</t></is></c>`
    : `<c r="${ref}"${s}/>`;
  return xml.slice(0, m.index) + nuevo + xml.slice(m.index + m[0].length);
}

// ---------- Nombres de hoja ----------
export function nombreHoja(cd: string, usados: Set<string>) {
  let base = cd.replace(/[[\]:*?/\\]/g, "-").replace(/^'+|'+$/g, "").trim() || "CD";
  base = base.slice(0, 31);
  let nombre = base;
  for (let n = 2; usados.has(nombre.toLowerCase()); n++) {
    const suf = ` (${n})`;
    nombre = base.slice(0, 31 - suf.length) + suf;
  }
  usados.add(nombre.toLowerCase());
  return nombre;
}

// ---------- ZIP (sin compresión) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(data: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // nombres en UTF-8
    lh.setUint16(8, 0, true); // sin compresión
    lh.setUint16(10, dosTime, true);
    lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, f.data.length, true);
    lh.setUint32(22, f.data.length, true);
    lh.setUint16(26, name.length, true);
    lh.setUint16(28, 0, true);
    locals.push(new Uint8Array(lh.buffer), name, f.data);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true);
    ch.setUint16(14, dosDate, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, f.data.length, true);
    ch.setUint32(24, f.data.length, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    centrals.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + f.data.length;
  }
  const centralSize = centrals.reduce((a, b) => a + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const parts = [...locals, ...centrals, new Uint8Array(end.buffer)];
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

// ---------- Armado del libro ----------
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL_IMAGE = `${NS_R}/image`;

function base64ABytes(b64: string) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function anclaFoto(img: XlsxImage, bloque: (typeof BLOQUES)[number], n: number, rid: string) {
  // Recuadro de la foto: columnas B..V, filas del bloque. Se ajusta sin deformar y centrada.
  const x0 = sumar(COL_PX, 0, 1);
  const w = sumar(COL_PX, 1, 22);
  const y0 = sumar(FILA_PX, 0, bloque.filaFoto - 1);
  const h = sumar(FILA_PX, bloque.filaFoto - 1, bloque.filaFinFoto);
  const pad = 6;
  const s = Math.min((w - 2 * pad) / img.width, (h - 2 * pad) / img.height);
  const iw = img.width * s;
  const ih = img.height * s;
  const col = aCelda(COL_PX, x0 + (w - iw) / 2);
  const row = aCelda(FILA_PX, y0 + (h - ih) / 2);
  const cx = Math.round(iw * EMU_PX);
  const cy = Math.round(ih * EMU_PX);
  return (
    `<xdr:oneCellAnchor><xdr:from><xdr:col>${col.idx}</xdr:col><xdr:colOff>${col.off}</xdr:colOff>` +
    `<xdr:row>${row.idx}</xdr:row><xdr:rowOff>${row.off}</xdr:rowOff></xdr:from><xdr:ext cx="${cx}" cy="${cy}"/>` +
    `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${n}" name="Foto ${n}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>` +
    `<xdr:blipFill><a:blip xmlns:r="${NS_R}" r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
    `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>` +
    `</xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`
  );
}

export function buildRegistroFotograficoXlsx(hojas: RegistroHoja[]): Uint8Array {
  const enc = new TextEncoder();
  const files: { name: string; data: Uint8Array }[] = [];
  const add = (name: string, text: string) => files.push({ name, data: enc.encode(text) });

  const usados = new Set<string>();
  const nombres = hojas.map((h) => nombreHoja(h.cd, usados));
  const overrides: string[] = [];

  files.push({ name: "xl/media/logo.jpeg", data: base64ABytes(LOGO_JPEG_BASE64) });

  hojas.forEach((h, i) => {
    const n = i + 1;
    let xml = SHEET_XML;
    if (i > 0) xml = xml.replace(' tabSelected="1"', "");
    xml = xml.replace(/<pageSetup([^>]*?) r:id="rId\d+"/, "<pageSetup$1"); // sin configuración de impresora del equipo original
    xml = xml.replace(/<drawing r:id="rId\d+"\/>/, '<drawing r:id="rId1"/>');
    xml = ponerTexto(xml, CELDAS.responsables, h.responsables);
    xml = ponerTexto(xml, CELDAS.orden, h.orden);
    xml = ponerTexto(xml, CELDAS.dd, h.dd);
    xml = ponerTexto(xml, CELDAS.mm, h.mm);
    xml = ponerTexto(xml, CELDAS.aa, h.aa);
    xml = ponerTexto(xml, CELDAS.direccion, h.direccion);
    xml = ponerTexto(xml, CELDAS.barrio, h.barrio);
    xml = ponerTexto(xml, CELDAS.finca, h.finca);

    let anclas = LOGO_ANCHOR_XML.replace(/r:embed="rId\d+"/, 'r:embed="rIdLogo"');
    const drawingRels = [`<Relationship Id="rIdLogo" Type="${REL_IMAGE}" Target="../media/logo.jpeg"/>`];
    BLOQUES.forEach((b, k) => {
      const foto = h.fotos[k];
      if (!foto) return;
      const lineas = cortarEnLineas(foto.observaciones ?? "").slice(0, LINEAS_OBSERVACIONES);
      lineas.forEach((ln, j) => {
        xml = ponerTexto(xml, `X${b.primeraLineaObs + j}`, ln);
      });
      const media = `foto_${n}_${k + 1}.jpeg`;
      files.push({ name: `xl/media/${media}`, data: foto.imagen.bytes });
      drawingRels.push(`<Relationship Id="rIdFoto${k + 1}" Type="${REL_IMAGE}" Target="../media/${media}"/>`);
      anclas += anclaFoto(foto.imagen, b, 10 + k, `rIdFoto${k + 1}`);
    });

    add(`xl/worksheets/sheet${n}.xml`, xml);
    add(
      `xl/worksheets/_rels/sheet${n}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="${NS_R}/drawing" Target="../drawings/drawing${n}.xml"/></Relationships>`
    );
    add(
      `xl/drawings/drawing${n}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${anclas}</xdr:wsDr>`
    );
    add(
      `xl/drawings/_rels/drawing${n}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRels.join("")}</Relationships>`
    );
    overrides.push(
      `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      `<Override PartName="/xl/drawings/drawing${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`
    );
  });

  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const sheetsXml = nombres.map((nm, i) => `<sheet name="${esc(nm)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("");
  const defined = nombres
    .map(
      (nm, i) =>
        `<definedName name="_xlnm.Print_Area" localSheetId="${i}">${esc(q(nm))}!$A$1:$AM$80</definedName>` +
        `<definedName name="_xlnm.Print_Titles" localSheetId="${i}">${esc(q(nm))}!$1:$1</definedName>`
    )
    .join("");
  add(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${NS_R}">` +
      `<workbookPr/><bookViews><workbookView activeTab="0"/></bookViews><sheets>${sheetsXml}</sheets>` +
      `<definedNames>${defined}</definedNames><calcPr calcId="191029"/></workbook>`
  );
  const n = hojas.length;
  add(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      hojas.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS_R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
      `<Relationship Id="rId${n + 1}" Type="${NS_R}/theme" Target="theme/theme1.xml"/>` +
      `<Relationship Id="rId${n + 2}" Type="${NS_R}/styles" Target="styles.xml"/>` +
      `<Relationship Id="rId${n + 3}" Type="${NS_R}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`
  );
  add("xl/styles.xml", STYLES_XML);
  add("xl/theme/theme1.xml", THEME_XML);
  add("xl/sharedStrings.xml", SHARED_STRINGS_XML);
  add("docProps/core.xml", CORE_XML);
  add("docProps/custom.xml", CUSTOM_XML);
  add(
    "docProps/app.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Excel</Application></Properties>`
  );
  add("_rels/.rels", ROOT_RELS_XML);
  add(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
      overrides.join("") +
      `<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
      `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
      `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
      `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>` +
      `<Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/></Types>`
  );

  // [Content_Types].xml primero, como lo hace Excel.
  files.sort((a, b) => (a.name === "[Content_Types].xml" ? -1 : b.name === "[Content_Types].xml" ? 1 : 0));
  return zip(files);
}
