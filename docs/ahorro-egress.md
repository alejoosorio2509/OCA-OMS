# Ahorro de egress (Supabase plan gratuito)

Casi todo el egress del proyecto es **Shared Pooler**: datos que la base envía al servidor en Render.
Storage (archivos) casi no consume.

## Qué se hizo
- **Listado de Órdenes en memoria** (`server/src/routes/workOrders.ts`, `getFullOrderList`):
  ordenar por columnas calculadas (por defecto "Fecha tentativa de gestión") obligaba a traer
  todas las órdenes en cada página. Ahora el resultado calculado se guarda hasta 5 minutos.
- **Calendario en memoria** (`server/src/calendarCache.ts`).
- **Siempre actualizado**: cualquier escritura en la base sube la "versión de datos"
  (`server/src/dataVersion.ts`, detectado en `server/src/prisma.ts`) y borra lo guardado en memoria.
- **Medición** (`server/src/egressStats.ts`): por día y por ruta, cuántas consultas, filas y bytes
  aproximados trae cada pantalla. Se guarda cada 10 minutos en la tabla `EgressStat`.

- **Escrituras sin devolver la fila completa** (15/12/2026): las escrituras cuyo resultado no se usa
  llevan `select: { id: true }`. La más grave era el avance de los cargues: cada actualización de
  progreso devolvía el archivo completo guardado en `CargueJob` (cientos de MB por cargue grande).
- **Listas del formulario Sol. CDS Nuevos** (`GET /sol-cds-nuevos/options`): antes leía ~13.000 filas
  de catálogos en cada apertura; ahora pide solo valores distintos (`groupBy`) y los guarda en memoria.
- **Subidas de archivo medidas en su ruta**: `conRuta()` / `mantenerRuta()` (en `egressStats.ts`)
  evitan que lo hecho después de recibir un archivo quede como "sin-ruta".

## Ver el consumo por pantalla
En Supabase > SQL Editor. Total por ruta (hoy):

```sql
select split_part(route, ' › ', 1) as ruta,
       sum(requests) as requests, sum(queries) as queries, sum(rows) as filas,
       pg_size_pretty(sum(bytes)) as datos
from "EgressStat"
where day = current_date
group by 1
order by sum(bytes) desc
limit 20;
```

Detalle de qué tabla y operación consume dentro de cada ruta:

```sql
select route, queries, rows, pg_size_pretty(bytes) as datos
from "EgressStat"
where day = current_date and route like '%›%'
order by bytes desc
limit 20;
```

Los bytes son una estimación (muestra de filas); sirven para comparar rutas entre sí.

## Para módulos nuevos
- Pedir solo las columnas necesarias (`select`), nunca filas completas si no hacen falta.
- En `update`/`create`/`upsert`/`delete` cuyo resultado no se usa, poner `select: { id: true }`.
- Rutas que reciben archivos: envolver el middleware de multer con `conRuta(...)`.
- Paginar en la base (`take`/`skip`) siempre que se pueda.
- Lo que casi no cambia (catálogos, calendario) leerlo con un cache como `calendarCache.ts`.
