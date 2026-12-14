// Generador del PDF "REGISTRO FOTOGRÁFICO" (RG02-WKI-HSEQ-HS-22-0175-CODE).
// Escrito sin librerías: dibuja el formato en vectores, usa Helvetica (fuente estándar de PDF)
// e inserta las fotos como JPEG. Todo se genera en el navegador; nada se guarda.

import { LOGO_ENEL_HEIGHT, LOGO_ENEL_JPEG_BASE64, LOGO_ENEL_WIDTH } from "./logoEnel";

export type PdfImage = { bytes: Uint8Array; width: number; height: number };

function logoEnel(): PdfImage {
  const bin = atob(LOGO_ENEL_JPEG_BASE64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, width: LOGO_ENEL_WIDTH, height: LOGO_ENEL_HEIGHT };
}

export type RegistroPagina = {
  cd: string;
  responsables: string;
  orden: string;
  dd: string;
  mm: string;
  aa: string;
  direccion: string;
  barrio: string;
  finca: string;
  fotos: { nombre: string; imagen: PdfImage; observaciones: string }[];
};

// ---------- Fuente ----------
// Anchos de Helvetica / Helvetica-Bold (unidades de 1/1000) para los códigos 32..255 de WinAnsi.
const HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,761,556,556,222,556,333,1000,556,556,333,1000,667,333,1000,556,611,556,556,222,222,333,333,350,556,1000,333,1000,500,333,944,556,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500];
const HELV_B = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,761,556,556,278,556,500,1000,556,556,333,1000,667,333,1000,556,611,556,556,278,278,500,500,350,556,1000,333,1000,556,333,944,556,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556];

// Caracteres de Windows-1252 en 0x80..0x9F (comillas tipográficas, guiones, etc.).
const CP1252_EXTRA: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
  0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91,
  0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98,
  0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f
};

function toWinAnsi(text: string): number[] {
  const out: number[] = [];
  for (const ch of text.normalize("NFC")) {
    const c = ch.codePointAt(0) ?? 63;
    if (c === 9 || c === 10 || c === 13) out.push(32);
    else if (c >= 32 && c < 127) out.push(c);
    else if (c >= 160 && c <= 255) out.push(c);
    else if (CP1252_EXTRA[c]) out.push(CP1252_EXTRA[c]);
    else out.push(63); // "?"
  }
  return out;
}

function textWidth(text: string, size: number, bold: boolean) {
  const table = bold ? HELV_B : HELV;
  let w = 0;
  for (const b of toWinAnsi(text)) w += table[b - 32] ?? 556;
  return (w * size) / 1000;
}

function pdfString(text: string) {
  let s = "(";
  for (const b of toWinAnsi(text)) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += "\\" + String.fromCharCode(b);
    else s += String.fromCharCode(b);
  }
  return s + ")";
}

// Corta el texto en líneas que quepan en el ancho dado (respeta los saltos de línea escritos).
function wrap(text: string, size: number, bold: boolean, maxW: number): string[] {
  const lines: string[] = [];
  for (const para of text.replace(/\r/g, "").split("\n")) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      continue;
    }
    let cur = "";
    for (let word of words) {
      // Palabra más larga que la línea: se parte.
      while (textWidth(word, size, bold) > maxW) {
        let i = word.length - 1;
        while (i > 1 && textWidth(word.slice(0, i), size, bold) > maxW) i--;
        if (cur) {
          lines.push(cur);
          cur = "";
        }
        lines.push(word.slice(0, i));
        word = word.slice(i);
      }
      const next = cur ? `${cur} ${word}` : word;
      if (textWidth(next, size, bold) <= maxW) cur = next;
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

// ---------- Geometría del formato ----------
// Carta vertical con márgenes de 0.2". Las medidas están en % del área útil, tomadas del Excel original.
const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 14.4;
const AREA_W = PAGE_W - 2 * MARGIN;
const AREA_H = PAGE_H - 2 * MARGIN;

const X = (pct: number) => MARGIN + (pct / 100) * AREA_W;
// y en PDF crece hacia arriba; los % se miden desde arriba.
const Y = (pct: number) => PAGE_H - MARGIN - (pct / 100) * AREA_H;

type Box = { x: number; y: number; w: number; h: number }; // y = borde inferior
function box(x1: number, x2: number, y1: number, y2: number): Box {
  return { x: X(x1), y: Y(y2), w: X(x2) - X(x1), h: Y(y1) - Y(y2) };
}

const GRIS = "0.749 0.749 0.749"; // #BFBFBF
const AZUL = "0.839 0.863 0.898"; // #D6DCE5
const BORDE_GRUESO = 1.5;
const BORDE_FINO = 0.6;

const FOTO_BLOQUES: [number, number][] = [
  [10.3, 30.8],
  [32.1, 52.6],
  [53.9, 74.4],
  [75.7, 96.2]
];

const PIE_LEGAL =
  "“La información contenida en este documento es propiedad del grupo Enel y debe ser usada solo para los fines para los que fue emitida, No se permite copiar o divulgar en ningún caso sin la autorización explícita del Grupo Enel”";

const f = (n: number) => (Math.round(n * 100) / 100).toString();

class Canvas {
  ops: string[] = [];
  fill(b: Box, rgb: string) {
    this.ops.push(`q ${rgb} rg ${f(b.x)} ${f(b.y)} ${f(b.w)} ${f(b.h)} re f Q`);
  }
  stroke(b: Box, width: number) {
    this.ops.push(`q 0 G ${f(width)} w ${f(b.x)} ${f(b.y)} ${f(b.w)} ${f(b.h)} re S Q`);
  }
  line(x1: number, y1: number, x2: number, y2: number, width: number, dotted = false) {
    const dash = dotted ? "[1 1.5] 0 d" : "[] 0 d";
    this.ops.push(`q 0 G ${f(width)} w ${dash} ${f(x1)} ${f(y1)} m ${f(x2)} ${f(y2)} l S Q`);
  }
  text(s: string, x: number, y: number, size: number, bold: boolean) {
    this.ops.push(`BT /${bold ? "F2" : "F1"} ${f(size)} Tf ${f(x)} ${f(y)} Td ${pdfString(s)} Tj ET`);
  }
  // Texto de una línea, centrado (o a la izquierda) y verticalmente al medio; reduce la fuente si no cabe.
  textInBox(s: string, b: Box, size: number, bold: boolean, align: "center" | "left" = "center", minSize = 6) {
    const pad = 3;
    let sz = size;
    while (sz > minSize && textWidth(s, sz, bold) > b.w - 2 * pad) sz -= 0.5;
    const w = textWidth(s, sz, bold);
    const x = align === "center" ? b.x + (b.w - w) / 2 : b.x + pad;
    const y = b.y + b.h / 2 - sz * 0.35;
    this.text(s, x, y, sz, bold);
  }
  image(name: string, b: Box) {
    this.ops.push(`q ${f(b.w)} 0 0 ${f(b.h)} ${f(b.x)} ${f(b.y)} cm /${name} Do Q`);
  }
}

// Ajusta una imagen dentro de una caja sin deformarla (contain), centrada.
function contain(img: PdfImage, b: Box, pad: number): Box {
  const aw = b.w - 2 * pad;
  const ah = b.h - 2 * pad;
  const s = Math.min(aw / img.width, ah / img.height);
  const w = img.width * s;
  const h = img.height * s;
  return { x: b.x + (b.w - w) / 2, y: b.y + (b.h - h) / 2, w, h };
}

function drawPage(c: Canvas, p: RegistroPagina, imgName: (i: number) => string, logoName: string | null) {
  // Encabezado
  const logo = box(0.5, 27.2, 0.4, 4.3);
  const titulo = box(27.2, 70.2, 0.4, 4.3);
  const codigo = box(70.2, 96.8, 0.4, 4.3);
  c.fill(titulo, GRIS);
  if (logoName) {
    // El logo se dibuja con su proporción; el tamaño real lo calcula buildPdf.
    c.ops.push(`%LOGO%`);
  }
  c.textInBox("REGISTRO FOTOGRÁFICO", titulo, 12, true);
  const lh = codigo.h / 3;
  ["RG02-WKI-HSEQ-HS-22-0175-CODE", "Versión 1", "24/08/2022"].forEach((t, i) => {
    c.textInBox(t, { x: codigo.x, y: codigo.y + codigo.h - lh * (i + 1), w: codigo.w, h: lh }, 9, true);
  });
  c.stroke(logo, BORDE_FINO);
  c.stroke(titulo, BORDE_FINO);
  c.stroke(codigo, BORDE_FINO);
  c.stroke(box(0.5, 96.8, 0.4, 4.3), BORDE_GRUESO);

  // Fila Empresa / Responsables / Orden / Fecha (rótulos arriba, valores abajo)
  const r1top = 4.7;
  const r1mid = 6.0;
  const r1bot = 7.3;
  const cols1: { x1: number; x2: number; label: string; value: string; bold?: boolean; size?: number }[] = [
    { x1: 0.5, x2: 27.2, label: "Empresa Colaboradora:", value: "OCA GLOBAL", bold: true, size: 10 },
    { x1: 27.2, x2: 59.5, label: "Responsables visita:", value: p.responsables },
    { x1: 59.5, x2: 80.8, label: "Orden de Trabajo", value: p.orden },
    { x1: 80.8, x2: 86.2, label: "DD", value: p.dd },
    { x1: 86.2, x2: 91.5, label: "MM", value: p.mm },
    { x1: 91.5, x2: 96.8, label: "AA", value: p.aa }
  ];
  for (const col of cols1) {
    const lb = box(col.x1, col.x2, r1top, r1mid);
    const vb = box(col.x1, col.x2, r1mid, r1bot);
    c.fill(lb, AZUL);
    c.textInBox(col.label, lb, 9, true);
    c.textInBox(col.value, vb, col.size ?? 9.5, !!col.bold);
    c.stroke(lb, BORDE_FINO);
    c.stroke(vb, BORDE_FINO);
  }

  // Fila Zona / Barrio / Finca
  const r2mid = 8.6;
  const r2bot = 9.9;
  const cols2 = [
    { x1: 0.5, x2: 43.5, label: "Zona de Influencia/ Dirección", value: p.direccion },
    { x1: 43.5, x2: 72.8, label: "Barrio/ Vereda", value: p.barrio },
    { x1: 72.8, x2: 96.8, label: "Finca", value: p.finca }
  ];
  for (const col of cols2) {
    const lb = box(col.x1, col.x2, r1bot, r2mid);
    const vb = box(col.x1, col.x2, r2mid, r2bot);
    c.fill(lb, AZUL);
    c.textInBox(col.label, lb, 9, true);
    c.textInBox(col.value, vb, 9.5, false);
    c.stroke(lb, BORDE_FINO);
    c.stroke(vb, BORDE_FINO);
  }
  c.stroke(box(0.5, 96.8, r1top, r2bot), BORDE_GRUESO);

  // Bloques de foto + observaciones
  FOTO_BLOQUES.forEach(([y1, y2], i) => {
    const foto = p.fotos[i];
    const fb = box(0.5, 56.8, y1, y2);
    if (foto) {
      c.image(imgName(i), contain(foto.imagen, fb, 2));
      // Leyenda con el nombre de la foto (esquina superior izquierda, fondo blanco)
      const lw = textWidth(foto.nombre, 8, true) + 6;
      const leg: Box = { x: fb.x + BORDE_GRUESO, y: fb.y + fb.h - BORDE_GRUESO - 11, w: lw, h: 11 };
      c.fill(leg, "1 1 1");
      c.text(foto.nombre, leg.x + 3, leg.y + 3, 8, true);
    }
    c.stroke(fb, BORDE_GRUESO);

    const ob = box(59.5, 96.8, y1, y2);
    const tituloObs = box(59.5, 96.8, y1, y1 + 1.3);
    c.fill(tituloObs, AZUL);
    c.textInBox("OBSERVACIONES", tituloObs, 9, true);
    c.stroke(tituloObs, BORDE_FINO);
    const lineasTop = tituloObs.y;
    const paso = (lineasTop - ob.y) / 15;
    for (let k = 1; k <= 15; k++) {
      const ly = lineasTop - paso * k;
      if (k < 15) c.line(ob.x + 3, ly, ob.x + ob.w - 3, ly, 0.5, true);
    }
    // Texto digitado sobre las 15 líneas, centrado (9 pt). Reduce hasta 7 pt si no cabe.
    const texto = (foto?.observaciones ?? "").trim();
    if (texto) {
      const maxW = ob.w - 8;
      let size = 9;
      let lines = wrap(texto, size, false, maxW);
      while (lines.length > 15 && size > 7) {
        size -= 0.5;
        lines = wrap(texto, size, false, maxW);
      }
      if (lines.length > 15) {
        lines = lines.slice(0, 15);
        let last = lines[14];
        while (last && textWidth(`${last}…`, size, false) > maxW) last = last.slice(0, -1);
        lines[14] = `${last}…`;
      }
      lines.forEach((ln, k) => {
        const w = textWidth(ln, size, false);
        const baseline = lineasTop - paso * (k + 1) + 1.5;
        c.text(ln, ob.x + (ob.w - w) / 2, baseline, size, false);
      });
    }
    c.stroke(ob, BORDE_GRUESO);
  });

  // Pie legal
  const pie = box(0.5, 100, 97.4, 100);
  const pieLines = wrap(PIE_LEGAL, 7.5, false, pie.w - 6);
  const plh = 8.5;
  const startY = pie.y + pie.h / 2 + ((pieLines.length - 1) * plh) / 2 - 2.6;
  pieLines.forEach((ln, k) => {
    const w = textWidth(ln, 7.5, false);
    c.text(ln, pie.x + (pie.w - w) / 2, startY - k * plh, 7.5, false);
  });
}

// ---------- Ensamblado del archivo PDF ----------

function latin1(s: string) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

// El logo va incluido en el código (no depende de archivos externos).
export function buildRegistroFotograficoPdf(paginas: RegistroPagina[]): Uint8Array {
  const logo = logoEnel();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const offsets: number[] = [];
  const push = (b: Uint8Array) => {
    chunks.push(b);
    size += b.length;
  };
  const objects: (Uint8Array | string)[][] = []; // índice = número de objeto - 1
  const reserve = () => {
    objects.push([]);
    return objects.length;
  };
  const set = (n: number, ...parts: (Uint8Array | string)[]) => {
    objects[n - 1] = parts;
  };
  const stream = (dict: string, data: Uint8Array) => [`<< ${dict} /Length ${data.length} >>\nstream\n`, data, "\nendstream"];

  const catalog = reserve();
  const pagesObj = reserve();
  const fontR = reserve();
  const fontB = reserve();
  set(fontR, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  set(fontB, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");

  const jpeg = (img: PdfImage) => {
    const n = reserve();
    set(n, ...stream(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`, img.bytes));
    return n;
  };
  const logoObj = jpeg(logo);

  const pageObjs: number[] = [];
  for (const p of paginas) {
    const imgObjs = p.fotos.map((ft) => jpeg(ft.imagen));
    const c = new Canvas();
    drawPage(c, p, (i) => `Im${i}`, "Logo");
    {
      // Misma posición que en el Excel (columnas D a I, filas 2 a 4), sin deformar el logo.
      const lb = contain(logo, box(6.35, 21.5, 0.79, 4.06), 0);
      const idx = c.ops.indexOf("%LOGO%");
      c.ops[idx] = `q ${f(lb.w)} 0 0 ${f(lb.h)} ${f(lb.x)} ${f(lb.y)} cm /Logo Do Q`;
    }
    const content = reserve();
    set(content, ...stream("", latin1(c.ops.join("\n"))));
    const xobj = imgObjs.map((n, i) => `/Im${i} ${n} 0 R`).join(" ") + ` /Logo ${logoObj} 0 R`;
    const page = reserve();
    set(
      page,
      `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Contents ${content} 0 R ` +
        `/Resources << /Font << /F1 ${fontR} 0 R /F2 ${fontB} 0 R >> /XObject << ${xobj} >> >> >>`
    );
    pageObjs.push(page);
  }
  set(pagesObj, `<< /Type /Pages /Kids [${pageObjs.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageObjs.length} >>`);

  // El CD es el "nombre de la hoja": se usa como etiqueta de página y como marcador de cada página.
  const outlines = reserve();
  const items = paginas.map(() => reserve());
  paginas.forEach((p, i) => {
    const prev = i > 0 ? ` /Prev ${items[i - 1]} 0 R` : "";
    const next = i < items.length - 1 ? ` /Next ${items[i + 1]} 0 R` : "";
    set(items[i], `<< /Title ${pdfString(`CD ${p.cd}`)} /Parent ${outlines} 0 R /Dest [${pageObjs[i]} 0 R /Fit]${prev}${next} >>`);
  });
  set(outlines, `<< /Type /Outlines /First ${items[0]} 0 R /Last ${items[items.length - 1]} 0 R /Count ${items.length} >>`);
  const labels = paginas.map((p, i) => `${i} << /P ${pdfString(`CD ${p.cd}`)} >>`).join(" ");
  set(
    catalog,
    `<< /Type /Catalog /Pages ${pagesObj} 0 R /Outlines ${outlines} 0 R /PageMode /UseOutlines /PageLabels << /Nums [${labels}] >> >>`
  );

  push(latin1("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"));
  objects.forEach((parts, i) => {
    offsets[i] = size;
    push(latin1(`${i + 1} 0 obj\n`));
    for (const part of parts) push(typeof part === "string" ? latin1(part) : part);
    push(latin1("\nendobj\n"));
  });
  const xref = size;
  let x = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) x += `${String(o).padStart(10, "0")} 00000 n \n`;
  x += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  push(latin1(x));

  const out = new Uint8Array(size);
  let pos = 0;
  for (const ch of chunks) {
    out.set(ch, pos);
    pos += ch.length;
  }
  return out;
}
