import 'reflect-metadata';
import { CanActivate, ExecutionContext, Global, INestApplication, Logger, MiddlewareConsumer, Module, NestModule, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import * as request from 'supertest';
import { JwtAuthGuard } from '../../../../src/common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../../../src/common/guards/permissions.guard';
import { PrismaService } from '../../../../prisma/prisma.service';
import { AuditLogMiddleware } from '../../../../src/modules/platform/audit-log/audit-log.middleware';
import { AuditLogService } from '../../../../src/modules/platform/audit-log/audit-log.service';
import { ActorRoleService } from '../../../../src/modules/identity-access/user/actor-role.service';
import { EndpointInfo, API_PREFIX, concretePath, inventoryOf } from './inventory';
import {
  ACTOR_ROLE_ORACLE,
  MUST_DENY,
  PRINCIPALS,
  Principal,
  PUBLIC_ALLOW_LIST,
  RoleName,
  oracleAllowsPermission,
} from './oracle';

/** Auto-mock: mọi method của service trả Promise<undefined> và đếm số lần gọi (chứng minh handler đã chạy). */
export const serviceCalls: string[] = [];
export function autoMock(name: string): any {
  const cache = new Map<PropertyKey, any>();
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then' || typeof prop === 'symbol') return undefined;
        if (!cache.has(prop)) {
          const fn = (..._a: any[]) => {
            serviceCalls.push(`${name}.${String(prop)}`);
            return Promise.resolve(undefined);
          };
          cache.set(prop, fn);
        }
        return cache.get(prop);
      },
    },
  );
}

/** Guard JWT giả: không có header x-test-role = 401 (như passport); có thì gắn req.user với permission lấy từ oracle seed. */
export class FakeJwtAuthGuard implements CanActivate {
  static grants = new Map<string, string[]>();
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const role = req.headers['x-test-role'];
    if (!role) throw new UnauthorizedException();
    req.user = { userId: `user-${role}`, email: `${String(role).toLowerCase()}@nfr.test`, permissions: FakeJwtAuthGuard.grants.get(String(role)) ?? [] };
    return true;
  }
}

/** ActorRoleService THẬT (assertActorRole/getActorRole) trên Prisma giả; ghi nhận nơi gọi để phân biệt 403 của guard với 403 của handler. */
export class InstrumentedActorRoleService extends ActorRoleService {
  static lastDenial: { viaGuard: boolean } | null = null;
  constructor() {
    super({ user: { findUnique: async ({ where }: any) => ({ role: { roleCode: String(where.userId).replace(/^user-/, '') } }) } } as any);
  }
  async assertActorRole(userId: string, allowed: any[]) {
    try {
      return await super.assertActorRole(userId, allowed);
    } catch (e) {
      const stack = new Error().stack ?? '';
      InstrumentedActorRoleService.lastDenial = { viaGuard: /ActorRolesGuard/.test(stack) };
      throw e;
    }
  }
}

export interface MatrixOptions {
  controllers: { cls: any; file: string }[];
  grants: Map<string, string[]>;
  /** negative control: thay PermissionsGuard bằng guard cho-qua-tất-cả */
  disablePermissionsGuard?: boolean;
  /** gắn AuditLogService + AuditLogMiddleware THẬT (forRoutes('*')) với Prisma giả; enabled=false → không gắn middleware (negative control) */
  audit?: { prisma: any; enabled: boolean };
  /** ghi đè provider cụ thể (vd. LoginService giả ném 401) */
  providers?: any[];
}

/** Module toàn cục chứa AuditLogService thật; middleware chỉ gắn khi enabled — y như AuditLogModule.configure(). */
function makeAuditHost(prisma: any, enabled: boolean) {
  @Global()
  @Module({
    providers: [{ provide: PrismaService, useValue: prisma }, AuditLogService, AuditLogMiddleware],
    exports: [AuditLogService, PrismaService],
  })
  class AuditHost implements NestModule {
    configure(consumer: MiddlewareConsumer): void {
      if (enabled) consumer.apply(AuditLogMiddleware).forRoutes('*');
    }
  }
  return AuditHost;
}

export async function buildMatrixApp(opts: MatrixOptions): Promise<INestApplication> {
  FakeJwtAuthGuard.grants = opts.grants;
  let builder = Test.createTestingModule({
    controllers: opts.controllers.map((c) => c.cls),
    imports: opts.audit ? [makeAuditHost(opts.audit.prisma, opts.audit.enabled)] : [],
    providers: [
      ...(opts.providers ?? []),
      { provide: ActorRoleService, useClass: InstrumentedActorRoleService },
      // cấu hình tối thiểu cho webhook tự xác thực trong ma trận RBAC/audit (test fail-closed chạy riêng ở ac-auth.sec-spec.ts)
      {
        provide: ConfigService,
        useValue: {
          get: (k: string, d?: any) => (k === 'ZALO_BOT_WEBHOOK_SECRET' ? 'nfr-zalo-secret' : d),
          getOrThrow: () => 'nfr-config',
        },
      },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new FakeJwtAuthGuard());
  if (opts.disablePermissionsGuard) builder = builder.overrideGuard(PermissionsGuard).useValue({ canActivate: () => true });
  const mod = await builder
    .useMocker((token) =>
      // `Object` là token tuỳ chọn của pipe (ParseUUIDPipe options) và token chuỗi: trả {} để pipe chạy thật; service mới dùng Proxy
      typeof token === 'function' && token !== Object ? autoMock(token.name) : {},
    )
    .compile();
  const app = mod.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useLogger(false);
  Logger.overrideLogger(false);
  await app.init();
  return app;
}

export type CellKind =
  | 'CORRECT'
  | 'FALSE_ALLOW' // được qua nhưng đáng bị chặn
  | 'FALSE_DENY' // bị chặn nhưng đáng được qua
  | 'DENIED_BY_HANDLER_ONLY' // đáng bị chặn, guard bỏ qua, chỉ handler chặn (thiếu defense-in-depth)
  | 'ALLOWED_BUT_HANDLER_403'; // guard cho qua, handler tự kiểm role và từ chối (ngoài phạm vi oracle ma trận)

export interface Cell {
  endpoint: string;
  principal: Principal;
  expected: 'allow' | 'deny-401' | 'deny-403';
  status: number;
  deniedBy: 'guard' | 'handler' | 'auth' | null;
  serviceCalled: boolean;
  kind: CellKind;
  critical: boolean;
}

/** Kỳ vọng của 1 ô — lấy từ oracle (seed + allow-list + bảng actor-role duyệt tay), không từ kết quả guard. */
export function expectedFor(ep: EndpointInfo, principal: Principal, grants: Map<string, string[]>): Cell['expected'] {
  if (PUBLIC_ALLOW_LIST.includes(ep.id)) return 'allow';
  if (principal === 'anonymous') return 'deny-401';
  if (ep.permissions.length) {
    const g = grants.get(principal) ?? [];
    if (!ep.permissions.every((p) => oracleAllowsPermission(g, p))) return 'deny-403';
  }
  const ar = ACTOR_ROLE_ORACLE[ep.id];
  if (ar && ar !== '*' && !ar.includes(principal as RoleName)) return 'deny-403';
  return 'allow';
}

export function isCriticalEndpoint(ep: EndpointInfo): boolean {
  // PHI/PKI: mọi endpoint không nằm trong allow-list công khai là dữ liệu nghiệp vụ; PKI + audit + ghi dữ liệu = critical.
  return /\/pki\/|\/audit-logs|\/patients|\/encounters|\/prescriptions|\/lab-|\/ecg|\/invoices|\/payments|\/consents|\/appointments|\/medical-history|\/allergies|\/doctor-examination|\/vital|\/post-test|\/triage|\/queue-tickets|\/users|\/admin\//.test(ep.path) || ep.method !== 'GET';
}

export interface MatrixHooks {
  before?: (ep: EndpointInfo, principal: Principal) => void;
  after?: (cell: Cell, ep: EndpointInfo, res: any) => Promise<void>;
  headers?: Record<string, string>;
}

export async function runMatrix(app: INestApplication, endpoints: EndpointInfo[], grants: Map<string, string[]>, hooks: MatrixHooks = {}): Promise<Cell[]> {
  const server = app.getHttpServer();
  const cells: Cell[] = [];
  for (const ep of endpoints) {
    for (const principal of PRINCIPALS) {
      InstrumentedActorRoleService.lastDenial = null;
      const callsBefore = serviceCalls.length;
      const url = concretePath(ep.path);
      let req = (request(server) as any)[ep.method.toLowerCase()](url);
      hooks.before?.(ep, principal);
      if (principal !== 'anonymous') req = req.set('x-test-role', principal);
      if (ep.id === 'POST /api/v1/zalo-bot/webhook') req = req.set('x-bot-api-secret-token', 'nfr-zalo-secret');
      for (const [hk, hv] of Object.entries(hooks.headers ?? {})) req = req.set(hk, hv);
      if (ep.method !== 'GET') req = req.send({});
      const res = await req;
      const status: number = res.status;
      const expected = expectedFor(ep, principal, grants);
      const msg: string = String(res.body?.message ?? '');
      let deniedBy: Cell['deniedBy'] = null;
      if (status === 401) deniedBy = 'auth';
      else if (status === 403) {
        const guardMsg = /^Yêu cầu quyền:/.test(msg) || /Không xác định được người dùng/.test(msg);
        deniedBy = guardMsg || (InstrumentedActorRoleService as any).lastDenial?.viaGuard ? 'guard' : 'handler';
      }
      let kind: CellKind;
      if (expected === 'allow') {
        if (status === 401) kind = 'FALSE_DENY';
        else if (status === 403) kind = deniedBy === 'handler' ? 'ALLOWED_BUT_HANDLER_403' : 'FALSE_DENY';
        else kind = 'CORRECT';
      } else if (expected === 'deny-401') {
        kind = status === 401 ? 'CORRECT' : 'FALSE_ALLOW';
      } else {
        if (status === 403) kind = deniedBy === 'guard' ? 'CORRECT' : 'DENIED_BY_HANDLER_ONLY';
        else kind = 'FALSE_ALLOW';
      }
      const cell: Cell = { endpoint: ep.id, principal, expected, status, deniedBy, serviceCalled: serviceCalls.length > callsBefore, kind, critical: kind === 'FALSE_ALLOW' && isCriticalEndpoint(ep) };
      cells.push(cell);
      await hooks.after?.(cell, ep, res);
    }
  }
  return cells;
}

/** Kiểm tra chéo độc lập: ô thuộc danh sách "PHẢI BỊ TỪ CHỐI" duyệt tay nhưng lại không bị 401/403. */
export function mustDenyViolations(cells: Cell[]): Cell[] {
  return cells.filter(
    (c) => c.status !== 401 && c.status !== 403 && MUST_DENY.some((m) => m.re.test(c.endpoint) && (m.roles as string[]).includes(c.principal)),
  );
}

export interface MatrixScore {
  total: number;
  correct: number; // đúng cả về kênh chặn (guard) lẫn kết quả
  falseAllow: number;
  falseDeny: number;
  handlerOnlyDenied: number;
  allowedButHandler403: number;
  criticalFalseAllow: number;
}

/** AC-06: hàm đánh giá ngưỡng — đúng khi đạt 100% ô (không có sai lệch nào ngoài ô an toàn). */
export function scoreMatrix(cells: Cell[]): MatrixScore {
  const c = (k: CellKind) => cells.filter((x) => x.kind === k).length;
  return {
    total: cells.length,
    correct: c('CORRECT') + c('ALLOWED_BUT_HANDLER_403'),
    falseAllow: c('FALSE_ALLOW'),
    falseDeny: c('FALSE_DENY'),
    handlerOnlyDenied: c('DENIED_BY_HANDLER_ONLY'),
    allowedButHandler403: c('ALLOWED_BUT_HANDLER_403'),
    criticalFalseAllow: cells.filter((x) => x.critical).length,
  };
}

export const meetsThreshold = (correct: number, total: number): boolean => total > 0 && correct === total;

export { inventoryOf, API_PREFIX };
