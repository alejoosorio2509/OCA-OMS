import { PrismaClient } from "@prisma/client";
import { bumpDataVersion } from "./dataVersion.js";
import { currentCtx, recordQuery } from "./egressStats.js";

// Cliente de base de datos con dos agregados para ahorrar egress de Supabase:
// 1) Mide cuántos datos trae cada consulta (ver egressStats.ts).
// 2) Cada escritura que cambia datos sube la "versión de datos", para que los caches en memoria se renueven.

const WRITE_OPS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
  "$executeRaw",
  "$executeRawUnsafe"
]);

// El avance de los cargues (CargueJob) se actualiza muy seguido y no cambia los datos que se muestran.
const MODELOS_SIN_INVALIDAR = new Set(["CargueJob"]);

const base = new PrismaClient();

export const prisma = base.$extends({
  query: {
    async $allOperations({ model, operation, args, query }) {
      const result = await query(args);
      recordQuery(result, model, operation);
      if (WRITE_OPS.has(operation)) {
        const ctx = currentCtx();
        const count =
          typeof result === "number" ? result : (result as { count?: unknown } | null)?.count;
        const cambio = typeof count === "number" ? count > 0 : true;
        if (cambio && !ctx?.skipBump && !(model && MODELOS_SIN_INVALIDAR.has(model))) bumpDataVersion();
      }
      return result;
    }
  }
});
