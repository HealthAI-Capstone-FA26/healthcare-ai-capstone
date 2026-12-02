import { INestApplication } from '@nestjs/common';
import { Controller, Get, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../src/common/guards/jwt-auth.guard';
import { RequirePermissions } from '../../../src/common/decorators/permissions.decorator';
import { AllowActorRoles } from '../../../src/common/decorators/actor-roles.decorator';
import { PermissionsGuard } from '../../../src/common/guards/permissions.guard';
import { buildInventory, countHttpDecoratorsInSource, EndpointInfo, inventoryOf } from './helpers/inventory';
import { ACTOR_ROLE_ORACLE, buildSeedOracle, PRINCIPALS, PUBLIC_ALLOW_LIST } from './helpers/oracle';
import { buildMatrixApp, Cell, meetsThreshold, mustDenyViolations, runMatrix, scoreMatrix } from './helpers/matrix';
import { ResultCollector } from './helpers/results';

const rc = new ResultCollector('ac-rbac');
const EXPECTED_ENDPOINTS = 205; // 53 controller, 205 endpoint (gồm 3 endpoint thêm/sửa/xoá item đơn thuốc)
const EXPECTED_CELLS = 1435; // 7 principal x 205

/** AC-03: hàm thuần — endpoint có metadata bảo mật nhưng thiếu guard tương ứng. */
export function decoratorWithoutGuard(eps: EndpointInfo[]): string[] {
  return eps
    .filter((e) => (e.permissions.length > 0 && !e.hasPermissionsGuard) || (e.actorRoles !== undefined && !e.hasActorRolesGuard))
    .map((e) => e.id);
}

describe('NFR-3 / M1 Access control (RBAC)', () => {
  let inv: ReturnType<typeof buildInventory>;
  let grants: Map<string, string[]>;
  let app: INestApplication;
  let cells: Cell[] = [];

  beforeAll(async () => {
    inv = buildInventory();
    grants = await buildSeedOracle();
    app = await buildMatrixApp({ controllers: inv.controllers, grants });
    cells = await runMatrix(app, inv.endpoints, grants);

    const noJwt = inv.endpoints.filter((e) => !e.hasJwtGuard).map((e) => e.id);
    const publicExtra = noJwt.filter((id) => !PUBLIC_ALLOW_LIST.includes(id));
    const dwg = decoratorWithoutGuard(inv.endpoints);
    const score = scoreMatrix(cells);
    rc.metric('M1', {
      controllers: inv.controllers.length,
      endpoints: inv.endpoints.length,
      principals: PRINCIPALS.length,
      cells: cells.length,
      ...score,
      decoratorWithoutGuard: dwg,
      publicExtra,
      noJwtCount: noJwt.length,
    });

    // ---- findings (suy ra từ dữ liệu đo, không hardcode)
    const byEndpoint = (k: Cell['kind']) => {
      const m = new Map<string, Cell[]>();
      for (const c of cells.filter((x) => x.kind === k)) m.set(c.endpoint, [...(m.get(c.endpoint) ?? []), c]);
      return m;
    };
    let n = 1;
    for (const [ep, cs] of byEndpoint('FALSE_ALLOW')) {
      const crit = cs.some((c) => c.critical);
      rc.finding({
        id: `DEF-AC-${String(n++).padStart(2, '0')}`,
        severity: crit ? 'critical' : 'high',
        metric: 'M1',
        target: ep,
        description: `False-allow: ${cs.map((c) => `${c.principal}→${c.status}`).join(', ')} (đáng bị chặn, endpoint không được bảo vệ bởi guard)`,
        repro: `npm run test:nfr:security -- ac-rbac   (ô: ${ep})`,
      });
    }
    for (const [ep, cs] of byEndpoint('FALSE_DENY')) {
      rc.finding({ id: `DEF-AC-${String(n++).padStart(2, '0')}`, severity: 'high', metric: 'M1', target: ep, description: `False-deny: ${cs.map((c) => c.principal).join(', ')}`, repro: `npm run test:nfr:security -- ac-rbac` });
    }
    for (const [ep, cs] of byEndpoint('DENIED_BY_HANDLER_ONLY')) {
      rc.finding({
        id: `DEF-AC-${String(n++).padStart(2, '0')}`,
        severity: 'high',
        metric: 'M1',
        target: ep,
        description: `Thiếu defense-in-depth: guard cho qua, chỉ handler (assertActorRole) chặn ${cs.map((c) => c.principal).join(', ')}`,
        repro: `npm run test:nfr:security -- ac-rbac`,
      });
    }
    for (const id of dwg) {
      if (!rc.findings.some((f) => f.target === id)) {
        rc.finding({ id: `DEF-AC-${String(n++).padStart(2, '0')}`, severity: 'high', metric: 'M1', target: id, description: 'Có @RequirePermissions/@AllowActorRoles nhưng không có guard thực thi → decorator vô tác dụng', repro: 'TC-NFR3-AC-03' });
      }
    }
  });

  afterAll(async () => {
    await app?.close();
    rc.flush();
  });

  it('TC-NFR3-AC-01 Inventory: đúng 53 controller / 202 endpoint, khớp số decorator đếm từ mã nguồn', () => {
    const src = countHttpDecoratorsInSource();
    expect(inv.controllers.length).toBe(53);
    expect(src.controllerFiles).toBe(inv.controllers.length);
    expect(inv.endpoints.length).toBe(EXPECTED_ENDPOINTS);
    expect(inv.endpoints.length).toBe(src.total);
    expect(new Set(inv.endpoints.map((e) => e.id)).size).toBe(inv.endpoints.length);
  });

  it('TC-NFR3-AC-02 Allow-list công khai: endpoint không-JWT đúng bằng allow-list 17 endpoint', () => {
    const noJwt = inv.endpoints.filter((e) => !e.hasJwtGuard).map((e) => e.id);
    const extra = noJwt.filter((id) => !PUBLIC_ALLOW_LIST.includes(id));
    const missing = PUBLIC_ALLOW_LIST.filter((id) => !noJwt.includes(id));
    expect({ extra, missing }).toEqual({ extra: [], missing: [] });
  });

  it('TC-NFR3-AC-03 Metadata không guard: 0 endpoint có @RequirePermissions/@AllowActorRoles mà thiếu guard thực thi', () => {
    expect(decoratorWithoutGuard(inv.endpoints)).toEqual([]);
  });

  it('TC-NFR3-AC-04a Ma trận có đủ 7 principal x 202 endpoint = 1,414 ô', () => {
    expect(PRINCIPALS.length).toBe(7);
    expect(cells.length).toBe(EXPECTED_CELLS);
  });

  it('TC-NFR3-AC-04b Ma trận: 0 false-allow (critical)', () => {
    const fa = cells.filter((c) => c.kind === 'FALSE_ALLOW').map((c) => `${c.principal} ${c.endpoint} -> ${c.status}`);
    expect(fa).toEqual([]);
  });

  it('TC-NFR3-AC-04c Ma trận: 0 false-deny', () => {
    const fd = cells.filter((c) => c.kind === 'FALSE_DENY').map((c) => `${c.principal} ${c.endpoint} -> ${c.status}`);
    expect(fd).toEqual([]);
  });

  it('TC-NFR3-AC-04d Ma trận: ô bị từ chối phải do GUARD (không chỉ do handler)', () => {
    const h = cells.filter((c) => c.kind === 'DENIED_BY_HANDLER_ONLY').map((c) => `${c.principal} ${c.endpoint}`);
    expect(h).toEqual([]);
  });

  it('TC-NFR3-AC-04e Kiểm tra chéo duyệt tay: endpoint PKI/audit/role-admin không lọt cho role bị cấm', () => {
    expect(mustDenyViolations(cells).map((c) => `${c.principal} ${c.endpoint} -> ${c.status}`)).toEqual([]);
  });

  it('TC-NFR3-AC-04f Oracle actor-role duyệt tay phủ đủ mọi endpoint có @AllowActorRoles (và ngược lại)', () => {
    const withMeta = inv.endpoints.filter((e) => e.actorRoles !== undefined).map((e) => e.id).sort();
    expect(Object.keys(ACTOR_ROLE_ORACLE).sort()).toEqual(withMeta);
  });

  it('TC-NFR3-AC-04g Cell thoả ngưỡng: 1,414/1,414 ô đúng', () => {
    const s = scoreMatrix(cells);
    expect(meetsThreshold(s.correct, s.total)).toBe(true);
    expect(s.total).toBe(EXPECTED_CELLS);
  });

  it('TC-NFR3-AC-06 Hàm đánh giá: 1,414/1,414 đạt; 1,413/1,414 không đạt; tập rỗng không đạt', () => {
    expect(meetsThreshold(1414, 1414)).toBe(true);
    expect(meetsThreshold(1413, 1414)).toBe(false);
    expect(meetsThreshold(0, 0)).toBe(false);
  });

  describe('TC-NFR3-AC-07 Negative controls', () => {
    it('(a) controller giả có @RequirePermissions nhưng không guard → AC-03 phải bắt', () => {
      @Controller('nfr-fake-a')
      class FakeNoGuardController {
        @Get('x')
        @RequirePermissions('appointment:update:all')
        x() {
          return 'x';
        }
        @Get('y')
        @UseGuards(JwtAuthGuard, PermissionsGuard)
        @RequirePermissions('appointment:update:all')
        y() {
          return 'y';
        }
        @Get('z')
        @AllowActorRoles('ADMIN')
        z() {
          return 'z';
        }
      }
      const eps = inventoryOf([{ cls: FakeNoGuardController, file: 'fake.controller.ts' }]);
      const caught = decoratorWithoutGuard(eps);
      const ok = caught.length === 2 && caught.some((c) => c.endsWith('/nfr-fake-a/x')) && caught.some((c) => c.endsWith('/nfr-fake-a/z')) && !caught.some((c) => c.endsWith('/nfr-fake-a/y'));
      rc.selfCheck('TC-NFR3-AC-07', ok);
      expect(ok).toBe(true);
    });

    it('(b) gỡ PermissionsGuard → ma trận phải ra false-allow', async () => {
      const sample = inv.controllers.filter((c) => /patient\.controller|invoice\.controller/.test(c.file));
      expect(sample.length).toBeGreaterThan(0);
      const eps = inventoryOf(sample).filter((e) => e.permissions.length > 0);
      const broken = await buildMatrixApp({ controllers: sample, grants, disablePermissionsGuard: true });
      try {
        const bad = await runMatrix(broken, eps, grants);
        const fa = scoreMatrix(bad).falseAllow;
        expect(fa).toBeGreaterThan(0);
        // đối chứng: cùng mẫu với guard thật → 0 false-allow
        const good = await buildMatrixApp({ controllers: sample, grants });
        try {
          const g = await runMatrix(good, eps, grants);
          expect(scoreMatrix(g).falseAllow).toBe(0);
          rc.selfCheck('TC-NFR3-AC-07', rc.selfChecks['TC-NFR3-AC-07'] !== 'FAIL' && fa > 0);
        } finally {
          await good.close();
        }
      } finally {
        await broken.close();
      }
    });
  });
});
