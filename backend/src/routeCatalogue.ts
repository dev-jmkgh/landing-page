import type { Express, RequestHandler } from 'express';

/**
 * Every route the API answers, with who may call it — read from the routers themselves
 * (phase 8 of docs/unified-platform.md), so it cannot drift from the code:
 *
 *   permissions — the codes `requirePermission` names on the route (any one admits);
 *   auth        — the sign-in each route needs, from the middleware tagged with `authKind`
 *                 on its way (the app-level mounts, the router's `use`, the route itself).
 *
 * Used by `npm run docs:api` (docs/api-reference.md) and by the e2e permission matrix, which
 * calls every permission-guarded route as someone without the permission.
 *
 * Express 4 keeps no mount path on a router layer, only its regular expression, so the path
 * is read back from that; the API mounts plain string prefixes, which read back exactly.
 */

export type AuthKind = 'website' | 'staff' | 'hr-office' | 'hr-employee' | 'approver' | 'app-access';

export type RouteInfo = {
  method: string;
  path: string;
  permissions: string[];
  auth: AuthKind[];
};

type Tagged = RequestHandler & { permissionCodes?: readonly string[]; authKind?: AuthKind };

/** Marks a middleware with the sign-in it requires, for the catalogue. */
export function tagAuth<T extends RequestHandler>(handler: T, kind: AuthKind): T {
  (handler as Tagged).authKind = kind;
  return handler;
}

type Layer = {
  route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Tagged }> };
  name?: string;
  handle: Tagged & { stack?: Layer[] };
  regexp?: RegExp & { fast_slash?: boolean };
};

function mountPath(layer: Layer): string {
  if (!layer.regexp || layer.regexp.fast_slash) return '';
  const match = layer.regexp.source.match(/^\^((?:\\\/[^\\?()]+)+)\\\/\?\(\?=\\\/\|\$\)$/);
  return match ? match[1]!.replace(/\\\//g, '/') : '';
}

type Applied = { prefix: string; auth: AuthKind[]; permissions: string[] };

function walk(stack: Layer[], prefix: string, inherited: Applied[], out: RouteInfo[]): void {
  const applied = [...inherited];
  for (const layer of stack) {
    if (layer.route) {
      const path = `${prefix}${layer.route.path}`;
      const own = layer.route.stack.map((entry) => entry.handle);
      const fromAbove = applied.filter((entry) => path === entry.prefix || path.startsWith(`${entry.prefix}/`) || entry.prefix === '');
      const auth = [...fromAbove.flatMap((entry) => entry.auth), ...own.map((handle) => handle.authKind).filter((kind): kind is AuthKind => Boolean(kind))];
      const permissions = [...fromAbove.flatMap((entry) => entry.permissions), ...own.flatMap((handle) => handle.permissionCodes ?? [])];
      for (const method of Object.keys(layer.route.methods)) {
        out.push({ method: method.toUpperCase(), path, permissions: [...new Set(permissions)], auth: [...new Set(auth)] });
      }
      continue;
    }
    const mount = `${prefix}${mountPath(layer)}`;
    if (layer.name === 'router' && Array.isArray(layer.handle.stack)) {
      walk(layer.handle.stack, mount, applied, out);
      continue;
    }
    if (layer.handle.authKind || layer.handle.permissionCodes) {
      applied.push({
        prefix: mount,
        auth: layer.handle.authKind ? [layer.handle.authKind] : [],
        permissions: [...(layer.handle.permissionCodes ?? [])],
      });
    }
  }
}

export function listRoutes(app: Express): RouteInfo[] {
  const router = (app as unknown as { _router?: { stack: Layer[] } })._router;
  const out: RouteInfo[] = [];
  if (router) walk(router.stack, '', [], out);
  return out;
}
