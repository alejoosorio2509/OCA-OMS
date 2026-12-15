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

## Ver el consumo por pantalla
En Supabase > SQL Editor:

```sql
select day, route, requests, queries, rows, pg_size_pretty(bytes) as datos
from "EgressStat"
where day >= current_date - 7
order by bytes desc
limit 30;
```

Los bytes son una estimación (muestra de filas); sirven para comparar rutas entre sí.

## Para módulos nuevos
- Pedir solo las columnas necesarias (`select`), nunca filas completas si no hacen falta.
- Paginar en la base (`take`/`skip`) siempre que se pueda.
- Lo que casi no cambia (catálogos, calendario) leerlo con un cache como `calendarCache.ts`.
