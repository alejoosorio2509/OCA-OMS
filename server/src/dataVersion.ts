// Contador de "versión de datos": sube cada vez que algo se escribe en la base.
// Lo usan los caches en memoria para saber si lo que guardaron sigue vigente.
// Así ahorramos egress de Supabase (plan gratuito) sin mostrar datos viejos.

let version = 0;

export function bumpDataVersion() {
  version++;
}

export function getDataVersion() {
  return version;
}
