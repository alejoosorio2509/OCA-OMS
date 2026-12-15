import { useRef, useState } from "react";
import { useAuth } from "../auth";
import "./CarguesPage.css";
import { API_URL } from "../apiUrl";
import type { LotesPreparados, TipoLotes } from "../cargueLotes";

// Cargues que se envían por lotes (la lectura del archivo se carga solo cuando se usa).
const TIPOS_LOTES = new Set<string>(["ACTUALIZACION", "DEVOLUCIONES", "ACTIVIDADES_BAREMO", "RECORRIDO_INCREMENTOS"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

type UploadType =
  | "ACTUALIZACION"
  | "DEVOLUCIONES"
  | "CALENDARIO"
  | "ACTIVIDADES_BAREMO"
  | "RECORRIDO_INCREMENTOS"
  | "LEVANTAMIENTO"
  | "ENTREGA_LEVANTAMIENTO"
  | "MODELO_CATEGORIA_MB"
  | "CIRCUITOS_SUBESTACIONES"
  | "UNIDADES_TERRITORIALES"
  | "COMPONENTES_AT"
  | "BACKLOG";

// Espera entre reintentos de un lote (Render gratis puede tardar ~1 minuto en despertar).
const ESPERAS_REINTENTO_MS = [3000, 10000, 20000, 40000];
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Progreso = { fase: "leyendo" | "enviando" | "cerrando"; actual: number; total: number; filas?: number; reintento?: number };
type Pendiente = { jobId: string; prep: LotesPreparados; siguiente: number; fileLabel: string };

async function leerRespuesta(res: Response) {
  const raw = await res.text();
  try {
    return (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
  } catch {
    return { message: raw } as Record<string, unknown>;
  }
}

export function CarguesPage() {
  const { token, user } = useAuth();
  const canCargues = user?.role === "ADMIN" || !!user?.canCargues;
  const [file, setFile] = useState<File | null>(null);
  const [uploadType, setUploadType] = useState<UploadType>("ACTUALIZACION");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: "success" | "error" } | null>(null);
  const [errorDetails, setErrorDetails] = useState<string[]>([]);
  const [progreso, setProgreso] = useState<Progreso | null>(null);
  const [pendiente, setPendiente] = useState<Pendiente | null>(null);
  const cancelarRef = useRef(false);

  if (!canCargues) return <div className="card">No autorizado.</div>;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setFile(e.target.files[0]);
      setMessage(null);
      setErrorDetails([]);
      setPendiente(null);
      setProgreso(null);
    }
  };

  // ---------- Cargue por lotes (Actualización, Devoluciones, Actividades Baremo, Recorrido Incrementos) ----------
  // El navegador parte el archivo y lo envía por partes; así Render no se cae con archivos grandes.
  const enviarLotes = async (p: Pendiente) => {
    const auth = { Authorization: `Bearer ${token}` };
    for (let i = p.siguiente; i < p.prep.totalLotes; i++) {
      if (cancelarRef.current) throw new Error("Cargue detenido. Puede continuar desde el lote " + (i + 1) + ".");
      let intento = 0;
      for (;;) {
        setProgreso({ fase: "enviando", actual: i + 1, total: p.prep.totalLotes, filas: p.prep.filasLote(i), reintento: intento });
        let res: Response | null = null;
        let detalle = "";
        try {
          const form = new FormData();
          form.append("indice", String(i));
          form.append("file", p.prep.archivoLote(i));
          res = await fetch(`${API_URL}/cargues/lotes/${p.jobId}/lote`, { method: "POST", headers: auth, body: form });
          if (res.ok) break;
          const obj = await leerRespuesta(res);
          detalle = String(obj.details ?? obj.error ?? obj.message ?? `HTTP ${res.status}`);
          // Errores que no se arreglan reintentando (datos inválidos, cargue cerrado, sin permiso).
          if (res.status >= 400 && res.status < 500 && ![408, 425, 429].includes(res.status)) {
            throw Object.assign(new Error(`Lote ${i + 1}: ${detalle}`), { definitivo: true });
          }
        } catch (err) {
          if (err && typeof err === "object" && "definitivo" in err) throw err;
          detalle = detalle || "sin conexión con el servidor";
        }
        if (intento >= ESPERAS_REINTENTO_MS.length) {
          setPendiente({ ...p, siguiente: i });
          throw new Error(`No se pudo enviar el lote ${i + 1} de ${p.prep.totalLotes} (${detalle}). Pulse "Continuar" para seguir desde ese lote.`);
        }
        await esperar(ESPERAS_REINTENTO_MS[intento]);
        intento++;
      }
      setPendiente({ ...p, siguiente: i + 1 });
    }

    setProgreso({ fase: "cerrando", actual: p.prep.totalLotes, total: p.prep.totalLotes });
    const res = await fetch(`${API_URL}/cargues/lotes/${p.jobId}/cerrar`, { method: "POST", headers: auth, body: new FormData() });
    const obj = await leerRespuesta(res);
    if (!res.ok) {
      setPendiente({ ...p, siguiente: p.prep.totalLotes });
      throw new Error(String(obj.details ?? obj.error ?? "No se pudo cerrar el cargue."));
    }
    setPendiente(null);
    const errorsCount = typeof obj.errors === "number" ? obj.errors : 0;
    const message = typeof obj.message === "string" ? obj.message : "Carga finalizada.";
    setMessage({ text: p.fileLabel + message, type: errorsCount > 0 ? "error" : "success" });
    const details = Array.isArray(obj.errorDetails) ? obj.errorDetails : [];
    if (details.length > 0 && details.every((v) => typeof v === "string")) setErrorDetails(details as string[]);
    if (errorsCount === 0) {
      setFile(null);
      const fileInput = document.getElementById("fileInput") as HTMLInputElement;
      if (fileInput) fileInput.value = "";
    }
  };

  const correrLotes = async (accion: () => Promise<void>) => {
    cancelarRef.current = false;
    setLoading(true);
    setMessage(null);
    setErrorDetails([]);
    try {
      await accion();
    } catch (err) {
      setMessage({ text: err instanceof Error ? err.message : "Error de conexión", type: "error" });
    } finally {
      setLoading(false);
      setProgreso(null);
    }
  };

  const iniciarLotes = (archivo: File, tipo: TipoLotes) =>
    correrLotes(async () => {
      setPendiente(null);
      setProgreso({ fase: "leyendo", actual: 0, total: 0 });
      await esperar(30); // deja que la pantalla muestre "Leyendo archivo..."
      const { prepararLotes } = await import("../cargueLotes");
      const prep = await prepararLotes(archivo, tipo);
      if (prep.totalFilas === 0) throw new Error("El archivo no tiene filas para cargar.");
      if (!prep.columnaOrdenEncontrada) {
        throw new Error("No se encontró la columna de la orden (Orden de trabajo / Orden / Código) en el encabezado del archivo.");
      }
      const res = await fetch(`${API_URL}/cargues/lotes/iniciar`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          type: tipo,
          fileName: archivo.name,
          fileSize: archivo.size,
          totalLotes: prep.totalLotes,
          totalFilas: prep.totalFilas
        })
      });
      const obj = await leerRespuesta(res);
      if (!res.ok || typeof obj.jobId !== "string") throw new Error(String(obj.details ?? obj.error ?? "No se pudo iniciar el cargue."));
      await enviarLotes({ jobId: obj.jobId, prep, siguiente: 0, fileLabel: `Archivo "${archivo.name}": ` });
    });

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) {
      setMessage({ text: "Por favor selecciona un archivo", type: "error" });
      return;
    }
    if (TIPOS_LOTES.has(uploadType)) {
      await iniciarLotes(file, uploadType as TipoLotes);
      return;
    }

    setLoading(true);
    setMessage(null);
    setErrorDetails([]);

    // Nombre del archivo que se está cargando, para mostrarlo en el mensaje de resultado.
    const fileLabel = `Archivo "${file.name}": `;

    const formData = new FormData();
    formData.append("file", file);
    formData.append("type", uploadType);
    formData.append("async", "1");

    try {
      const res = await fetch(`${API_URL}/cargues/upload`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`
        },
        body: formData
      });

      const raw = await res.text();
      let data: unknown = null;
      try {
        data = raw ? JSON.parse(raw) : {};
      } catch {
        data = { message: raw };
      }

      const obj = (typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {}) as Record<
        string,
        unknown
      >;

      if (!res.ok) {
        const details = (obj.details ?? obj.error ?? obj.message) as string | undefined;
        throw new Error(details || "Error al subir el archivo");
      }

      if (typeof obj.jobId === "string" && obj.jobId.trim()) {
        const jobId = obj.jobId.trim();
        setMessage({ text: "Procesando cargue en servidor...", type: "success" });
        const start = Date.now();
        for (;;) {
          if (Date.now() - start > 30 * 60 * 1000) {
            throw new Error("El cargue está tardando demasiado. Revisa Render Logs.");
          }
          await new Promise((r) => setTimeout(r, 2000));
          let jobRes: Response;
          try {
            jobRes = await fetch(`${API_URL}/cargues/jobs/${jobId}`, {
              headers: { Authorization: `Bearer ${token}` }
            });
          } catch {
            continue;
          }
          const job = (await jobRes.json().catch(() => null)) as unknown;
          if (!jobRes.ok) {
            if (jobRes.status === 404) continue;
            continue;
          }
          const jobObj = isRecord(job) ? job : {};
          const status = typeof jobObj.status === "string" ? jobObj.status : "";
          if (status === "RUNNING" || status === "QUEUED") continue;
          if (status === "ERROR") {
            const errMsg = typeof jobObj.error === "string" ? jobObj.error : "Error en el cargue";
            throw new Error(errMsg);
          }
          const result = isRecord(jobObj.result) ? jobObj.result : {};
          const errorsCount = typeof result.errors === "number" ? result.errors : 0;
          const message = typeof result.message === "string" ? result.message : "Carga finalizada.";
          setMessage({ text: fileLabel + message, type: errorsCount > 0 ? "error" : "success" });
          const details = Array.isArray(result.errorDetails) ? result.errorDetails : [];
          if (details.length > 0 && details.every((v: unknown) => typeof v === "string")) setErrorDetails(details as string[]);
          if (errorsCount === 0) {
            setFile(null);
            const fileInput = document.getElementById("fileInput") as HTMLInputElement;
            if (fileInput) fileInput.value = "";
          }
          return;
        }
      }

      const errorsCount = typeof obj.errors === "number" ? (obj.errors as number) : 0;
      const message = typeof obj.message === "string" ? obj.message : "Carga finalizada.";
      setMessage({ text: fileLabel + message, type: errorsCount > 0 ? "error" : "success" });

      const details = Array.isArray(obj.errorDetails) ? obj.errorDetails : [];
      if (details.length > 0 && details.every((v) => typeof v === "string")) setErrorDetails(details as string[]);
      
      if (errorsCount === 0) {
        setFile(null);
        const fileInput = document.getElementById("fileInput") as HTMLInputElement;
        if (fileInput) fileInput.value = "";
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Error de conexión";
      setMessage({ text: msg, type: "error" });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="card cargues-page">
      <h2>Sección de Cargues</h2>
      <p className="description">
        Sube archivos de cargue en formato CSV o Excel.
      </p>

      <form onSubmit={handleUpload} className="upload-form">
        <div className="field">
          <label>Tipo de Carga</label>
          <select 
            value={uploadType} 
            onChange={(e) => setUploadType(e.target.value as UploadType)}
            disabled={loading}
          >
            <option value="ACTUALIZACION">Actualización</option>
            <option value="DEVOLUCIONES">Devoluciones</option>
            <option value="CALENDARIO">Calendario</option>
            <option value="ACTIVIDADES_BAREMO">Actividades Baremo</option>
            <option value="RECORRIDO_INCREMENTOS">Recorrido Incrementos</option>
            <option value="LEVANTAMIENTO">Levantamiento</option>
            <option value="ENTREGA_LEVANTAMIENTO">Entrega Levantamiento</option>
            <option value="MODELO_CATEGORIA_MB">Modelo Categoría MB</option>
            <option value="CIRCUITOS_SUBESTACIONES">Circuitos/Subestaciones</option>
            <option value="UNIDADES_TERRITORIALES">Unidades territoriales</option>
            <option value="COMPONENTES_AT">Cargue componentes AT</option>
            <option value="BACKLOG">Backlog</option>
          </select>
        </div>

        <div className="field">
          <label>Archivo (CSV, Excel)</label>
          <input 
            id="fileInput"
            type="file" 
            accept=".csv, .xlsx, .xls" 
            onChange={handleFileChange}
            disabled={loading}
          />
        </div>

        {progreso && (
          <div className="message success">
            {progreso.fase === "leyendo"
              ? "Leyendo y preparando el archivo en su equipo..."
              : progreso.fase === "cerrando"
                ? "Finalizando el cargue..."
                : `Enviando lote ${progreso.actual} de ${progreso.total} (${progreso.filas ?? 0} filas)` +
                  (progreso.reintento ? ` — reintento ${progreso.reintento}, el servidor puede estar despertando...` : "")}
            {progreso.total > 0 ? (
              <div style={{ marginTop: 8, height: 8, background: "#e5e7eb", borderRadius: 4, overflow: "hidden" }}>
                <div
                  style={{
                    width: `${Math.round(((progreso.fase === "cerrando" ? progreso.total : progreso.actual - 1) / progreso.total) * 100)}%`,
                    height: "100%",
                    background: "#0b3a5c"
                  }}
                />
              </div>
            ) : null}
          </div>
        )}

        {message && (
          <div className={`message ${message.type}`}>
            {message.text}
          </div>
        )}

        {errorDetails.length > 0 && (
          <div className="error-list">
            <h4>Detalles de errores:</h4>
            <ul>
              {errorDetails.map((err, idx) => (
                <li key={idx}>{err}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="actions">
          <button type="submit" className="btn" disabled={loading || !file}>
            {loading ? "Cargando..." : "Subir Archivo"}
          </button>
          {loading && progreso?.fase === "enviando" ? (
            <button
              type="button"
              className="btn"
              style={{ background: "#fff", color: "#0b3a5c", border: "1px solid #0b3a5c", marginLeft: 8 }}
              onClick={() => {
                cancelarRef.current = true;
              }}
            >
              Detener después de este lote
            </button>
          ) : null}
          {!loading && pendiente ? (
            <button
              type="button"
              className="btn"
              style={{ marginLeft: 8 }}
              onClick={() => void correrLotes(() => enviarLotes(pendiente))}
            >
              {pendiente.siguiente >= pendiente.prep.totalLotes
                ? "Continuar: finalizar cargue"
                : `Continuar desde el lote ${pendiente.siguiente + 1} de ${pendiente.prep.totalLotes}`}
            </button>
          ) : null}
        </div>
      </form>

      <div className="info-box">
        <h3>Instrucciones</h3>
        <ul>
          <li>Asegúrate de que el archivo tenga el formato correcto.</li>
          <li>Se recomienda cargar el archivo de actualización de bloques de 4k.</li>
          <li>Los archivos permitidos son .csv, .xlsx y .xls.</li>
          <li>
            Actualización, Devoluciones, Actividades Baremo y Recorrido Incrementos se envían por lotes: el archivo se
            prepara en su equipo y se manda por partes, sin límite práctico de tamaño. No cierre la página hasta que termine.
          </li>
          <li>Calendario y los demás cargues: máximo 50MB.</li>
        </ul>
        {uploadType === "CIRCUITOS_SUBESTACIONES" ? (
          <>
            <h4 style={{ marginTop: 12 }}>Columnas requeridas (Circuitos/Subestaciones)</h4>
            <ul>
              <li>COD_CIRCUITO</li>
              <li>NOM_CIRCUITO</li>
              <li>NOM_SUBESTACION</li>
            </ul>
          </>
        ) : null}
        {uploadType === "UNIDADES_TERRITORIALES" ? (
          <>
            <h4 style={{ marginTop: 12 }}>Columnas requeridas (Unidades territoriales)</h4>
            <ul>
              <li>MUNICIPIO</li>
              <li>TER_DESC</li>
              <li>ORG_DESC</li>
            </ul>
          </>
        ) : null}
        {uploadType === "COMPONENTES_AT" ? (
          <>
            <h4 style={{ marginTop: 12 }}>Columnas requeridas (Cargue componentes AT)</h4>
            <ul>
              <li>FECHA ASIGNACION ENEL</li>
              <li>ROTULO</li>
              <li>TIPO</li>
              <li>TECNOLOGO</li>
            </ul>
          </>
        ) : null}
      </div>
    </div>
  );
}
