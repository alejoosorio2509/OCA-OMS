const TZ = "America/Bogota";

const fmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: TZ,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
});

function parts(d: Date) {
  const p: Record<string, string> = {};
  for (const x of fmt.formatToParts(d)) p[x.type] = x.value;
  return p;
}

// dd/mm/yyyy HH:mm (hora de Bogotá), igual para todos los usuarios sin importar el idioma del navegador.
export function formatDateTime(d: Date) {
  const p = parts(d);
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

// dd/mm/yyyy (hora de Bogotá)
export function formatDate(d: Date) {
  const p = parts(d);
  return `${p.day}/${p.month}/${p.year}`;
}
