# Regla para módulos nuevos: siempre con permiso por usuario

Todo módulo nuevo debe tener su propio permiso, que el administrador activa o desactiva por usuario
en la pantalla **Usuarios**. Los usuarios ADMIN siempre tienen acceso a todo.

El permiso nuevo arranca **desactivado** (`false`) para todos los usuarios existentes y nuevos,
salvo que se decida lo contrario.

## Lugares que hay que tocar (ejemplo: `canRegistroFotografico` / `REGISTRO_FOTOGRAFICO`)

Copiar en cada lugar lo que ya existe para `canSolCdsNuevos` / `SOL_CDS_NUEVOS`.

### Servidor
1. `server/prisma/schema.prisma`: modelo `User`, campo `canXxx Boolean @default(false)`.
2. `server/src/index.ts`: en `ensureUserPermissionColumns`, el
   `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "canXxx" BOOLEAN NOT NULL DEFAULT false`
   (crea la columna en Supabase al arrancar, sin migración manual).
3. `server/src/auth.ts`: tipo `access`, `PermissionKey`, `select` de `loadAccess`
   y las dos listas de `requirePermission` / `requireAnyPermission`.
4. `server/src/routes/users.ts`: los `select`, los dos esquemas zod (crear y editar) y el `update`.
5. `server/src/routes/auth.ts`: los `select` y las respuestas de login y `/me`.
6. Rutas del módulo: `requireAuth, requirePermission("XXX")` en cada endpoint.

### Frontend
7. `web/src/api.ts`: tipo `User`, `createUser` y `updateUser`.
8. `web/src/pages/UsersPage.tsx`: tipos, estado, casilla al crear usuario, columna de la tabla,
   reinicio del formulario y la etiqueta de "Módulos".
9. `web/src/Layout.tsx`: `const canXxx = user?.role === "ADMIN" || !!user?.canXxx;` y mostrar el
   enlace del menú solo si `canXxx`.
10. La página del módulo: si no tiene permiso, mostrar `No autorizado.`

Después de desplegar y activar el permiso, el usuario recarga la página (F5) para ver el menú nuevo.
