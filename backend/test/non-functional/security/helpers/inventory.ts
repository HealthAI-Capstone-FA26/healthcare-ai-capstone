import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { PATH_METADATA, METHOD_METADATA, GUARDS_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { PERMISSIONS_KEY } from '../../../../src/common/decorators/permissions.decorator';
import { ACTOR_ROLES_KEY } from '../../../../src/common/decorators/actor-roles.decorator';
import { JwtAuthGuard } from '../../../../src/common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../../src/common/guards/permissions.guard';
import { ActorRolesGuard } from '../../../../src/common/guards/actor-roles.guard';

export const SRC_ROOT = path.resolve(__dirname, '../../../../src');
export const API_PREFIX = '/api/v1';

export interface EndpointInfo {
  id: string; // "METHOD /api/v1/path"
  method: string; // GET | POST ...
  path: string; // đường dẫn đầy đủ có tham số :param
  controller: string;
  handler: string;
  controllerFile: string;
  hasJwtGuard: boolean;
  hasPermissionsGuard: boolean;
  hasActorRolesGuard: boolean;
  permissions: string[]; // @RequirePermissions (route ưu tiên hơn class)
  actorRoles: string[] | undefined; // @AllowActorRoles (route ưu tiên hơn class); undefined = không gắn
}

export function listControllerFiles(dir = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listControllerFiles(p));
    else if (e.name.endsWith('.controller.ts')) out.push(p);
  }
  return out.sort();
}

const METHOD_NAME: Record<number, string> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.DELETE]: 'DELETE',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.ALL]: 'ALL',
  [RequestMethod.OPTIONS]: 'OPTIONS',
  [RequestMethod.HEAD]: 'HEAD',
};

const norm = (p: unknown): string => {
  const s = Array.isArray(p) ? String(p[0]) : String(p ?? '');
  return s.replace(/^\/+|\/+$/g, '');
};

/** Nạp mọi file *.controller.ts và trả về các class có metadata @Controller. */
export function loadControllers(): { cls: any; file: string }[] {
  const res: { cls: any; file: string }[] = [];
  for (const file of listControllerFiles()) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file);
    for (const exp of Object.values<any>(mod)) {
      if (typeof exp === 'function' && Reflect.hasMetadata(PATH_METADATA, exp) && !res.find((r) => r.cls === exp)) {
        res.push({ cls: exp, file });
      }
    }
  }
  return res;
}

const guardsOf = (target: any): any[] => Reflect.getMetadata(GUARDS_METADATA, target) ?? [];

export function inventoryOf(controllers: { cls: any; file: string }[]): EndpointInfo[] {
  const endpoints: EndpointInfo[] = [];
  for (const { cls, file } of controllers) {
    const base = norm(Reflect.getMetadata(PATH_METADATA, cls));
    const classGuards = guardsOf(cls);
    for (const name of Object.getOwnPropertyNames(cls.prototype)) {
      if (name === 'constructor') continue;
      const handler = cls.prototype[name];
      if (typeof handler !== 'function') continue;
      const m = Reflect.getMetadata(METHOD_METADATA, handler);
      if (m === undefined) continue;
      const sub = norm(Reflect.getMetadata(PATH_METADATA, handler));
      const full = `${API_PREFIX}/${[base, sub].filter(Boolean).join('/')}`.replace(/\/+$/, '');
      const guards = [...classGuards, ...guardsOf(handler)];
      const perms =
        Reflect.getMetadata(PERMISSIONS_KEY, handler) ?? Reflect.getMetadata(PERMISSIONS_KEY, cls) ?? [];
      const roles: string[] | undefined =
        Reflect.getMetadata(ACTOR_ROLES_KEY, handler) ?? Reflect.getMetadata(ACTOR_ROLES_KEY, cls);
      const method = METHOD_NAME[m] ?? String(m);
      endpoints.push({
        id: `${method} ${full}`,
        method,
        path: full,
        controller: cls.name,
        handler: name,
        controllerFile: path.relative(SRC_ROOT, file).replace(/\\/g, '/'),
        hasJwtGuard: guards.includes(JwtAuthGuard),
        hasPermissionsGuard: guards.includes(PermissionsGuard),
        hasActorRolesGuard: guards.includes(ActorRolesGuard),
        permissions: perms,
        actorRoles: roles,
      });
    }
  }
  endpoints.sort((a, b) => a.id.localeCompare(b.id));
  return endpoints;
}

export function buildInventory(): { controllers: { cls: any; file: string }[]; endpoints: EndpointInfo[] } {
  const controllers = loadControllers();
  return { controllers, endpoints: inventoryOf(controllers) };
}

/** Đếm decorator @Get/@Post/@Put/@Patch/@Delete trong mã nguồn (đối chiếu độc lập với metadata runtime). */
export function countHttpDecoratorsInSource(): { total: number; byMethod: Record<string, number>; controllerFiles: number } {
  const byMethod: Record<string, number> = { GET: 0, POST: 0, PUT: 0, PATCH: 0, DELETE: 0 };
  const files = listControllerFiles();
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const re = /^[ \t]*@(Get|Post|Put|Patch|Delete)\(/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) byMethod[m[1].toUpperCase()]++;
  }
  return { total: Object.values(byMethod).reduce((a, b) => a + b, 0), byMethod, controllerFiles: files.length };
}

export const uuid = (n = 1) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const concretePath = (p: string) => p.replace(/:[A-Za-z0-9_]+/g, uuid(1));
