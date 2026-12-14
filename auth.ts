import jwt from "jsonwebtoken";
import { env } from "./env.js";
import type { Request, Response, NextFunction } from "express";
import { prisma } from "./prisma.js";

export type AuthTokenPayload = {
  sub: string;
  role: "ADMIN" | "USER";
  email: string;
};

export function signToken(payload: AuthTokenPayload): string {
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn: "8h" });
}

export function verifyToken(token: string): AuthTokenPayload {
  return jwt.verify(token, env.JWT_SECRET) as AuthTokenPayload;
}

declare module "express-serve-static-core" {
  interface Request {
    auth?: AuthTokenPayload;
    access?: {
      role: "ADMIN" | "USER";
      canOrders: boolean;
      canProgramacion: boolean;
      canLevantamiento: boolean;
      canSolCdsNuevos: boolean;
      canRegistroFotografico: boolean;
      canCargues: boolean;
      canExportes: boolean;
      canUsers: boolean;
    };
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.header("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ error: "NO_AUTH" });
    return;
  }

  try {
    req.auth = verifyToken(match[1]);
    next();
  } catch {
    res.status(401).json({ error: "INVALID_TOKEN" });
  }
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.auth?.role !== "ADMIN") {
    res.status(403).json({ error: "FORBIDDEN" });
    return;
  }
  next();
}

export type PermissionKey =
  | "ORDERS"
  | "PROGRAMACION"
  | "LEVANTAMIENTO"
  | "SOL_CDS_NUEVOS"
  | "REGISTRO_FOTOGRAFICO"
  | "CARGUES"
  | "EXPORTES"
  | "USERS";

async function loadAccess(req: Request) {
  if (req.access) return req.access;
  if (!req.auth) return undefined;
  const user = await prisma.user.findUnique({
    where: { id: req.auth.sub },
    select: {
      role: true,
      canOrders: true,
      canProgramacion: true,
      canLevantamiento: true,
      canSolCdsNuevos: true,
      canRegistroFotografico: true,
      canCargues: true,
      canExportes: true,
      canUsers: true
    }
  });
  if (!user) return undefined;
  req.access = user;
  return user;
}

export function requirePermission(permission: PermissionKey) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth) {
      res.status(401).json({ error: "NO_AUTH" });
      return;
    }
    if (req.auth.role === "ADMIN") {
      next();
      return;
    }
    const access = await loadAccess(req);
    if (!access) {
      res.status(401).json({ error: "NOT_FOUND" });
      return;
    }

    const ok =
      (permission === "ORDERS" && access.canOrders) ||
      (permission === "PROGRAMACION" && access.canProgramacion) ||
      (permission === "LEVANTAMIENTO" && access.canLevantamiento) ||
      (permission === "SOL_CDS_NUEVOS" && access.canSolCdsNuevos) ||
      (permission === "REGISTRO_FOTOGRAFICO" && access.canRegistroFotografico) ||
      (permission === "CARGUES" && access.canCargues) ||
      (permission === "EXPORTES" && access.canExportes) ||
      (permission === "USERS" && access.canUsers);

    if (!ok) {
      res.status(403).json({ error: "FORBIDDEN" });
      return;
    }
    next();
  };
}

export function requireAnyPermission(...permissions: PermissionKey[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth) {
      res.status(401).json({ error: "NO_AUTH" });
      return;
    }
    if (req.auth.role === "ADMIN") {
      next();
      return;
    }

    const access = await loadAccess(req);
    if (!access) {
      res.status(401).json({ error: "NOT_FOUND" });
      return;
    }

    const hasPermission = permissions.some((permission) => {
      return (
        (permission === "ORDERS" && access.canOrders) ||
        (permission === "PROGRAMACION" && access.canProgramacion) ||
        (permission === "LEVANTAMIENTO" && access.canLevantamiento) ||
        (permission === "SOL_CDS_NUEVOS" && access.canSolCdsNuevos) ||
        (permission === "REGISTRO_FOTOGRAFICO" && access.canRegistroFotografico) ||
        (permission === "CARGUES" && access.canCargues) ||
        (permission === "EXPORTES" && access.canExportes) ||
        (permission === "USERS" && access.canUsers)
      );
    });

    if (!hasPermission) {
      res.status(403).json({ error: "FORBIDDEN" });
      return;
    }

    next();
  };
}
