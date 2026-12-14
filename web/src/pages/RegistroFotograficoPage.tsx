import React, { useEffect, useRef, useState } from "react";
import { API_URL } from "../apiUrl";
import { useAuth } from "../auth";
import {
  buildRegistroFotograficoXlsx,
  cortarEnLineas,
  LINEAS_OBSERVACIONES,
  type RegistroHoja,
  type XlsxImage
} from "../registroFotograficoXlsx";

// Registro fotográfico: busca una orden en la hoja de Google (en vivo), deja elegir CDs,
// cargar 4 fotos con observaciones por CD y genera un Excel con una hoja por CD (la hoja se llama como el CD). Nada se guarda: todo vive en memoria.

const FOTO_NOMBRES = ["ROTULO", "CD", "PLACA DE CARACTERISTICAS", "PANORAMICA"] as const;
const MAX_LADO = 1600;
const CALIDAD_JPEG = 0.8;

type CdHoja = {
  cd: string;
  llave: string;
  responsable: string;
  direccion: string;
  barrio: string;
  finca: string;
  fecha: { dd: string; mm: string; yyyy: string } | null;
};

type Foto = { imagen: XlsxImage; preview: string; observaciones: string } | { imagen: null; preview: null; observaciones: string };

type Tarjeta = {
  cd: string;
  responsables: string;
  dd: string;
  mm: string;
  aa: string;
  direccion: string;
  barrio: string;
  finca: string;
  fotos: Foto[];
};

function hoyBogota() {
  const p: Record<string, string> = {};
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Bogota", day: "2-digit", month: "2-digit", year: "numeric" });
  for (const x of fmt.formatToParts(new Date())) p[x.type] = x.value;
  return { dd: p.day, mm: p.month, yyyy: p.year };
}

// Corrige la rotación de la cámara (EXIF), reduce a máx. 1600 px por lado y convierte a JPEG.
async function prepararFoto(file: File): Promise<{ imagen: XlsxImage; preview: string }> {
  let source: CanvasImageSource;
  let w: number;
  let h: number;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    source = bmp;
    w = bmp.width;
    h = bmp.height;
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      source = img;
      w = img.naturalWidth;
      h = img.naturalHeight;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (!w || !h) throw new Error("IMAGEN_INVALIDA");
  const s = Math.min(1, MAX_LADO / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * s));
  const ch = Math.max(1, Math.round(h * s));
  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("CANVAS");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(source, 0, 0, cw, ch);
  if ("close" in source && typeof source.close === "function") source.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", CALIDAD_JPEG));
  if (!blob) throw new Error("JPEG");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { imagen: { bytes, width: cw, height: ch }, preview: URL.createObjectURL(blob) };
}

const noPipe = (v: string) => v.replaceAll("|", "");

// Botón claro para usar sobre las tarjetas blancas (el .btn-outline del sistema es para la barra oscura).
const btnClaro: React.CSSProperties = {
  background: "#ffffff",
  color: "#0b3a5c",
  border: "1px solid #0b3a5c",
  boxShadow: "none"
};

const TIPO_MOVER = "application/x-registro-foto";

export function RegistroFotograficoPage() {
  const { token, user } = useAuth();
  const canRegistroFotografico = user?.role === "ADMIN" || !!user?.canRegistroFotografico;
  const [orden, setOrden] = useState("");
  const [ordenActual, setOrdenActual] = useState<string | null>(null);
  const [cdsHoja, setCdsHoja] = useState<CdHoja[]>([]);
  const [cdSel, setCdSel] = useState("");
  const [tarjetas, setTarjetas] = useState<Tarjeta[]>([]);
  const [buscando, setBuscando] = useState(false);
  const [generando, setGenerando] = useState(false);
  const [cargandoFoto, setCargandoFoto] = useState<string | null>(null);
  const [arrastrando, setArrastrando] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [archivoUrl, setArchivoUrl] = useState<string | null>(null);
  const archivoUrlRef = useRef<string | null>(null);
  const tarjetasRef = useRef<Tarjeta[]>([]);
  tarjetasRef.current = tarjetas;

  // Libera la memoria de las vistas previas y del Excel al salir de la pantalla.
  useEffect(
    () => () => {
      for (const t of tarjetasRef.current) for (const f of t.fotos) if (f.preview) URL.revokeObjectURL(f.preview);
      if (archivoUrlRef.current) URL.revokeObjectURL(archivoUrlRef.current);
    },
    []
  );

  function limpiarArchivo() {
    if (archivoUrlRef.current) URL.revokeObjectURL(archivoUrlRef.current);
    archivoUrlRef.current = null;
    setArchivoUrl(null);
  }

  async function buscar(refresh = false) {
    const o = orden.trim();
    setError(null);
    setAviso(null);
    if (!o) {
      setError("Digite el número de orden.");
      return;
    }
    if (tarjetas.length && ordenActual && o !== ordenActual) {
      setError(`Ya hay CDs agregados de la orden ${ordenActual}. Pulse "Nuevo registro" para cambiar de orden.`);
      return;
    }
    setBuscando(true);
    try {
      const qs = new URLSearchParams({ orden: o });
      if (refresh) qs.set("refresh", "1");
      const res = await fetch(`${API_URL}/registro-fotografico/cds?${qs}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {}
      });
      const data = (await res.json().catch(() => null)) as { cds?: CdHoja[]; message?: string } | null;
      if (!res.ok) {
        setCdsHoja([]);
        setCdSel("");
        setError(data?.message ?? "No se pudo consultar la hoja de Google.");
        return;
      }
      const cds = data?.cds ?? [];
      setOrdenActual(o);
      setCdsHoja(cds);
      const libre = cds.find((c) => !tarjetas.some((t) => t.cd === c.cd));
      setCdSel(libre?.cd ?? "");
    } catch {
      setError("No se pudo conectar con el servidor.");
    } finally {
      setBuscando(false);
    }
  }

  function agregarCd() {
    setError(null);
    const c = cdsHoja.find((x) => x.cd === cdSel);
    if (!c || !ordenActual) return;
    if (tarjetas.some((t) => t.cd === c.cd)) {
      setError(`El CD ${c.cd} ya está agregado.`);
      return;
    }
    const fecha = c.fecha ?? hoyBogota();
    const nueva: Tarjeta = {
      cd: c.cd,
      responsables: c.responsable,
      dd: fecha.dd,
      mm: fecha.mm,
      aa: fecha.yyyy.slice(-2),
      direccion: c.direccion,
      barrio: c.barrio,
      finca: c.finca,
      fotos: FOTO_NOMBRES.map(() => ({ imagen: null, preview: null, observaciones: "" }))
    };
    const lista = [...tarjetas, nueva];
    setTarjetas(lista);
    const libre = cdsHoja.find((x) => !lista.some((t) => t.cd === x.cd));
    setCdSel(libre?.cd ?? "");
    limpiarArchivo();
  }

  function quitarCd(cd: string) {
    const t = tarjetas.find((x) => x.cd === cd);
    if (t) for (const f of t.fotos) if (f.preview) URL.revokeObjectURL(f.preview);
    setTarjetas(tarjetas.filter((x) => x.cd !== cd));
    if (!cdSel) setCdSel(cd);
    limpiarArchivo();
  }

  function nuevoRegistro() {
    for (const t of tarjetas) for (const f of t.fotos) if (f.preview) URL.revokeObjectURL(f.preview);
    setTarjetas([]);
    setCdsHoja([]);
    setCdSel("");
    setOrdenActual(null);
    setOrden("");
    setError(null);
    setAviso(null);
    limpiarArchivo();
  }

  function editar(cd: string, patch: Partial<Tarjeta>) {
    setTarjetas((prev) => prev.map((t) => (t.cd === cd ? { ...t, ...patch } : t)));
    limpiarArchivo();
  }

  function editarFoto(cd: string, i: number, patch: Partial<Foto>) {
    setTarjetas((prev) =>
      prev.map((t) => (t.cd === cd ? { ...t, fotos: t.fotos.map((f, k) => (k === i ? ({ ...f, ...patch } as Foto) : f)) } : t))
    );
    limpiarArchivo();
  }

  async function onFoto(cd: string, i: number, file: File | undefined) {
    if (!file) return;
    setError(null);
    const key = `${cd}-${i}`;
    setCargandoFoto(key);
    try {
      const { imagen, preview } = await prepararFoto(file);
      setTarjetas((prev) =>
        prev.map((t) => {
          if (t.cd !== cd) return t;
          const anterior = t.fotos[i]?.preview;
          if (anterior) URL.revokeObjectURL(anterior);
          return { ...t, fotos: t.fotos.map((f, k) => (k === i ? { ...f, imagen, preview } : f)) };
        })
      );
      limpiarArchivo();
    } catch {
      setError(`No se pudo leer la foto ${FOTO_NOMBRES[i]} del CD ${cd}. Use una imagen JPG o PNG.`);
    } finally {
      setCargandoFoto(null);
    }
  }

  // Varias fotos a la vez: la primera va a la casilla elegida y las demás a las siguientes casillas.
  async function onFotos(cd: string, i: number, files: File[]) {
    const imagenes = files.filter((f) => f.type.startsWith("image/") || /\.(jpe?g|png|heic|heif|webp|bmp|gif)$/i.test(f.name));
    if (!imagenes.length) {
      if (files.length) setError("Solo se pueden cargar imágenes.");
      return;
    }
    for (let k = 0; k < imagenes.length && i + k < FOTO_NOMBRES.length; k++) {
      await onFoto(cd, i + k, imagenes[k]);
    }
  }

  // Arrastrar una foto ya cargada a otra casilla del mismo CD: las intercambia (las observaciones no se mueven).
  function intercambiarFotos(cd: string, desde: number, hacia: number) {
    if (desde === hacia) return;
    setTarjetas((prev) =>
      prev.map((t) => {
        if (t.cd !== cd) return t;
        const fotos = t.fotos.map((f) => ({ ...f })) as Foto[];
        const a = fotos[desde];
        const b = fotos[hacia];
        fotos[desde] = { ...b, observaciones: a.observaciones } as Foto;
        fotos[hacia] = { ...a, observaciones: b.observaciones } as Foto;
        return { ...t, fotos };
      })
    );
    limpiarArchivo();
  }

  function onDrop(e: React.DragEvent, cd: string, i: number) {
    e.preventDefault();
    setArrastrando(null);
    const mover = e.dataTransfer.getData(TIPO_MOVER);
    if (mover) {
      const [cdOrigen, idx] = mover.split("|");
      if (cdOrigen === cd) intercambiarFotos(cd, Number(idx), i);
      else setError("Las fotos solo se pueden mover dentro del mismo CD.");
      return;
    }
    void onFotos(cd, i, Array.from(e.dataTransfer.files));
  }

  async function generarExcel() {
    setError(null);
    setAviso(null);
    if (!tarjetas.length || !ordenActual) {
      setError("Agregue al menos un CD.");
      return;
    }
    const faltantes: string[] = [];
    for (const t of tarjetas) {
      const sin = FOTO_NOMBRES.filter((_, i) => !t.fotos[i].imagen);
      if (sin.length) faltantes.push(`CD ${t.cd}: ${sin.join(", ")}`);
    }
    if (faltantes.length) {
      setError(`Faltan fotos. ${faltantes.join(" · ")}`);
      return;
    }
    setGenerando(true);
    try {
      const hojas: RegistroHoja[] = tarjetas.map((t) => ({
        cd: t.cd,
        responsables: t.responsables,
        orden: ordenActual,
        dd: t.dd,
        mm: t.mm,
        aa: t.aa,
        direccion: t.direccion,
        barrio: t.barrio,
        finca: t.finca,
        fotos: t.fotos.map((f) => ({ imagen: f.imagen as XlsxImage, observaciones: f.observaciones }))
      }));
      const bytes = buildRegistroFotograficoXlsx(hojas);
      const blob = new Blob([bytes as BlobPart], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      });
      limpiarArchivo();
      const url = URL.createObjectURL(blob);
      archivoUrlRef.current = url;
      setArchivoUrl(url);
      const a = document.createElement("a");
      a.href = url;
      a.download = `RegistroFotografico_${ordenActual}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setAviso(`Excel generado con ${hojas.length} ${hojas.length === 1 ? "hoja" : "hojas"} (una por CD).`);
    } catch {
      setError("No se pudo generar el Excel.");
    } finally {
      setGenerando(false);
    }
  }

  if (!canRegistroFotografico) return <div className="card">No autorizado.</div>;

  const disponibles = cdsHoja.filter((c) => !tarjetas.some((t) => t.cd === c.cd));

  return (
    <div style={{ display: "grid", gap: 14, maxWidth: 1100 }}>
      <div className="card">
        <h2>Registro fotográfico</h2>
        <p style={{ marginTop: 0 }}>
          Digite la orden, elija los CDs diligenciados en el formulario, cargue las 4 fotos de cada uno y genere el Excel (una hoja por CD). Las fotos no se
          guardan en el sistema.
        </p>

        {error ? <div className="message error">{error}</div> : null}
        {aviso ? <div className="message success">{aviso}</div> : null}

        <form
          className="row"
          style={{ alignItems: "end", flexWrap: "wrap", gap: 10 }}
          onSubmit={(e) => {
            e.preventDefault();
            void buscar(false);
          }}
        >
          <div className="field" style={{ minWidth: 220, flex: "0 1 260px" }}>
            <label>ORDEN DE TRABAJO</label>
            <input value={orden} inputMode="numeric" onChange={(e) => setOrden(noPipe(e.target.value))} disabled={buscando} />
          </div>
          <button className="btn" disabled={buscando || !orden.trim()}>
            {buscando ? "Buscando..." : "Buscar"}
          </button>
          <button
            type="button"
            className="btn"
            style={btnClaro}
            disabled={buscando || !orden.trim()}
            title="Vuelve a leer la hoja de Google sin esperar"
            onClick={() => void buscar(true)}
          >
            Actualizar
          </button>
          {tarjetas.length || ordenActual ? (
            <button type="button" className="btn" style={btnClaro} onClick={nuevoRegistro} disabled={generando}>
              Nuevo registro
            </button>
          ) : null}
        </form>

        {ordenActual && cdsHoja.length ? (
          <div className="row" style={{ alignItems: "end", flexWrap: "wrap", gap: 10, marginTop: 12 }}>
            <div className="field" style={{ minWidth: 220, flex: "0 1 320px" }}>
              <label>CD (orden {ordenActual})</label>
              <select value={cdSel} onChange={(e) => setCdSel(e.target.value)} disabled={!disponibles.length}>
                {disponibles.length ? null : <option value="">Todos los CDs ya están agregados</option>}
                {disponibles.map((c) => (
                  <option key={c.cd} value={c.cd}>
                    {c.cd}
                    {c.direccion ? ` — ${c.direccion}` : ""}
                  </option>
                ))}
              </select>
            </div>
            <button type="button" className="btn" onClick={agregarCd} disabled={!cdSel}>
              {tarjetas.length ? "Agregar otro CD" : "Agregar CD"}
            </button>
          </div>
        ) : null}
      </div>

      {tarjetas.map((t) => (
        <div className="card" key={t.cd}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <h3 style={{ margin: 0 }}>CD {t.cd}</h3>
            <button type="button" className="btn" style={btnClaro} onClick={() => quitarCd(t.cd)} disabled={generando}>
              Quitar CD
            </button>
          </div>

          <div style={{ display: "grid", gap: 10, gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", marginTop: 10 }}>
            <div className="field">
              <label>Responsables visita</label>
              <input value={t.responsables} onChange={(e) => editar(t.cd, { responsables: e.target.value })} />
            </div>
            <div className="field">
              <label>Zona de Influencia/ Dirección</label>
              <input value={t.direccion} onChange={(e) => editar(t.cd, { direccion: e.target.value })} />
            </div>
            <div className="field">
              <label>Barrio/ Vereda</label>
              <input value={t.barrio} onChange={(e) => editar(t.cd, { barrio: e.target.value })} />
            </div>
            <div className="field">
              <label>Finca</label>
              <input value={t.finca} onChange={(e) => editar(t.cd, { finca: e.target.value })} />
            </div>
            <div className="field">
              <label>Fecha (DD / MM / AA)</label>
              <div style={{ display: "flex", gap: 6 }}>
                <input value={t.dd} maxLength={2} inputMode="numeric" style={{ width: 52 }} onChange={(e) => editar(t.cd, { dd: e.target.value.replace(/\D/g, "") })} />
                <input value={t.mm} maxLength={2} inputMode="numeric" style={{ width: 52 }} onChange={(e) => editar(t.cd, { mm: e.target.value.replace(/\D/g, "") })} />
                <input value={t.aa} maxLength={2} inputMode="numeric" style={{ width: 52 }} onChange={(e) => editar(t.cd, { aa: e.target.value.replace(/\D/g, "") })} />
              </div>
            </div>
          </div>

          <div style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", marginTop: 14 }}>
            {FOTO_NOMBRES.map((nombre, i) => {
              const f = t.fotos[i];
              const key = `${t.cd}-${i}`;
              return (
                <div key={nombre} style={{ border: "1px solid #d0d5dd", borderRadius: 8, padding: 10, display: "grid", gap: 8 }}>
                  <strong>
                    {i + 1}. {nombre}
                  </strong>
                  <label
                    title="Haga clic para elegir la foto, o arrástrela aquí"
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = e.dataTransfer.types.includes(TIPO_MOVER) ? "move" : "copy";
                      if (arrastrando !== key) setArrastrando(key);
                    }}
                    onDragLeave={() => setArrastrando((v) => (v === key ? null : v))}
                    onDrop={(e) => onDrop(e, t.cd, i)}
                    style={{
                      height: 170,
                      background: arrastrando === key ? "#e0ecf7" : "#f3f4f6",
                      border: `2px dashed ${arrastrando === key ? "#0b3a5c" : "#d0d5dd"}`,
                      borderRadius: 6,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      overflow: "hidden",
                      cursor: "pointer",
                      textAlign: "center",
                      padding: 6
                    }}
                  >
                    {cargandoFoto === key ? (
                      <span>Procesando...</span>
                    ) : f.preview ? (
                      <img
                        src={f.preview}
                        alt={nombre}
                        draggable
                        title="Arrastre la foto a otra casilla para intercambiarlas"
                        onDragStart={(e) => {
                          e.dataTransfer.setData(TIPO_MOVER, `${t.cd}|${i}`);
                          e.dataTransfer.effectAllowed = "move";
                        }}
                        onDragEnd={() => setArrastrando(null)}
                        style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", cursor: "grab" }}
                      />
                    ) : (
                      <span style={{ color: "#667085" }}>
                        Arrastre la foto aquí
                        <br />o haga clic para elegirla
                      </span>
                    )}
                    <input
                      type="file"
                      accept="image/*"
                      multiple
                      style={{ display: "none" }}
                      onChange={(e) => {
                        void onFotos(t.cd, i, Array.from(e.target.files ?? []));
                        e.target.value = "";
                      }}
                    />
                  </label>
                  <label className="btn" style={{ ...btnClaro, textAlign: "center", cursor: "pointer" }}>
                    {f.imagen ? "Tomar / cambiar foto" : "Tomar foto"}
                    <input
                      type="file"
                      accept="image/*"
                      capture="environment"
                      style={{ display: "none" }}
                      onChange={(e) => {
                        void onFoto(t.cd, i, e.target.files?.[0]);
                        e.target.value = "";
                      }}
                    />
                  </label>
                  <div className="field" style={{ margin: 0 }}>
                    <label>Observaciones</label>
                    <textarea
                      rows={3}
                      value={f.observaciones}
                      onChange={(e) => editarFoto(t.cd, i, { observaciones: e.target.value })}
                    />
                    {(() => {
                      // El formato tiene 15 líneas de observaciones por foto.
                      const usadas = f.observaciones.trim() ? cortarEnLineas(f.observaciones).length : 0;
                      const pasa = usadas > LINEAS_OBSERVACIONES;
                      return (
                        <small style={{ color: pasa ? "#b42318" : "#667085" }}>
                          {usadas}/{LINEAS_OBSERVACIONES} líneas
                          {pasa ? " — el texto que pase de 15 líneas no aparecerá en el Excel" : ""}
                        </small>
                      );
                    })()}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}

      {tarjetas.length ? (
        <div className="card row" style={{ alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <button type="button" className="btn btn-accent" onClick={() => void generarExcel()} disabled={generando || !!cargandoFoto}>
            {generando ? "Generando Excel..." : `Generar Excel (${tarjetas.length} ${tarjetas.length === 1 ? "hoja" : "hojas"})`}
          </button>
          {archivoUrl && ordenActual ? (
            <a
              className="btn"
              style={{ ...btnClaro, textDecoration: "none" }}
              href={archivoUrl}
              download={`RegistroFotografico_${ordenActual}.xlsx`}
            >
              Descargar de nuevo
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
