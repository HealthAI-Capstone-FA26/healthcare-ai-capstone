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
const EXPECTED_CONTROLLERS = 53;
const EXPECTED_ENDPOINTS = 203; // cập nhật theo mã nguồn hiện tại (trước đây 202; dự án đã thêm 1 endpoint): 53 controller, 203 endpoint
const EXPECTED_CELLS = 7 * EXPECTED_ENDPOINTS; // 7 principal x 203 = 1,421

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
  const kinds = () => cells.reduce((m: Record<string, number>, c) => ((m[c.kind] = (m[c.kind] ?? 0) + 1), m), {});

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

  it('TC-NFR3-AC-01 Inventory: đúng 53 controller / 203 endpoint, khớp số decorator đếm từ mã nguồn', () => {
    const src = countHttpDecoratorsInSource();
    rc.detail(`controllers: ${inv.controllers.length} (controller files in source: ${src.controllerFiles}); endpoints: ${inv.endpoints.length} (HTTP decorators counted in source: ${src.total}); unique endpoint ids: ${new Set(inv.endpoints.map((e) => e.id)).size}`);
    expect(inv.controllers.length).toBe(EXPECTED_CONTROLLERS);
    expect(src.controllerFiles).toBe(inv.controllers.length);
    expect(inv.endpoints.length).toBe(EXPECTED_ENDPOINTS);
    expect(inv.endpoints.length).toBe(src.total);
    expect(new Set(inv.endpoints.map((e) => e.id)).size).toBe(inv.endpoints.length);
  });

  it('TC-NFR3-AC-02 Allow-list công khai: endpoint không-JWT đúng bằng allow-list 17 endpoint', () => {
    const noJwt = inv.endpoints.filter((e) => !e.hasJwtGuard).map((e) => e.id);
    const extra = noJwt.filter((id) => !PUBLIC_ALLOW_LIST.includes(id));
    const missing = PUBLIC_ALLOW_LIST.filter((id) => !noJwt.includes(id));
    rc.detail(`endpoints without JWT guard: ${noJwt.length}; allow-list size: ${PUBLIC_ALLOW_LIST.length}; extra (public outside allow-list): ${extra.length}${extra.length ? ' → ' + extra.join(', ') : ''}; missing from inventory: ${missing.length}${missing.length ? ' → ' + missing.join(', ') : ''}`);
    rc.detail(`allow-list: ${PUBLIC_ALLOW_LIST.join(' | ')}`);
    expect({ extra, missing }).toEqual({ extra: [], missing: [] });
  });

  it('TC-NFR3-AC-03 Metadata không guard: 0 endpoint có @RequirePermissions/@AllowActorRoles mà thiếu guard thực thi', () => {
    const dwg = decoratorWithoutGuard(inv.endpoints);
    rc.detail(`endpoints with @RequirePermissions: ${inv.endpoints.filter((e) => e.permissions.length > 0).length}; with @AllowActorRoles: ${inv.endpoints.filter((e) => e.actorRoles !== undefined).length}; decorator-without-guard: ${dwg.length}${dwg.length ? ' → ' + dwg.join(', ') : ''}`);
    expect(dwg).toEqual([]);
  });

  it('TC-NFR3-AC-04a Ma trận có đủ 7 principal x 203 endpoint = 1,421 ô', () => {
    rc.detail(`principals (${PRINCIPALS.length}): ${PRINCIPALS.map((p: any) => (typeof p === 'string' ? p : p.name ?? p.role ?? JSON.stringify(p))).join(', ')}; endpoints: ${inv.endpoints.length}; cells: ${cells.length} (expected ${EXPECTED_CELLS})`);
    expect(PRINCIPALS.length).toBe(7);
    expect(cells.length).toBe(EXPECTED_CELLS);
  });

  it('TC-NFR3-AC-04b Ma trận: 0 false-allow (critical)', () => {
    const fa = cells.filter((c) => c.kind === 'FALSE_ALLOW').map((c) => `${c.principal} ${c.endpoint} -> ${c.status}`);
    rc.detail(`false-allow: ${fa.length} (critical: ${cells.filter((c) => c.kind === 'FALSE_ALLOW' && c.critical).length}); cells by kind: ${JSON.stringify(kinds())}`);
    if (fa.length) rc.detail(`false-allow cells: ${fa.slice(0, 20).join(' ; ')}`);
    expect(fa).toEqual([]);
  });

  it('TC-NFR3-AC-04c Ma trận: 0 false-deny', () => {
    const fd = cells.filter((c) => c.kind === 'FALSE_DENY').map((c) => `${c.principal} ${c.endpoint} -> ${c.status}`);
    rc.detail(`false-deny: ${fd.length}; cells by kind: ${JSON.stringify(kinds())}`);
    if (fd.length) rc.detail(`false-deny cells: ${fd.slice(0, 20).join(' ; ')}`);
    expect(fd).toEqual([]);
  });

  it('TC-NFR3-AC-04d Ma trận: ô bị từ chối phải do GUARD (không chỉ do handler)', () => {
    const h = cells.filter((c) => c.kind === 'DENIED_BY_HANDLER_ONLY').map((c) => `${c.principal} ${c.endpoint}`);
    rc.detail(`denied-by-handler-only: ${h.length}; cells by kind: ${JSON.stringify(kinds())}`);
    if (h.length) rc.detail(`cells: ${h.slice(0, 20).join(' ; ')}`);
    expect(h).toEqual([]);
  });

  it('TC-NFR3-AC-04e Kiểm tra chéo duyệt tay: endpoint PKI/audit/role-admin không lọt cho role bị cấm', () => {
    const md = mustDenyViolations(cells).map((c) => `${c.principal} ${c.endpoint} -> ${c.status}`);
    rc.detail(`must-deny violations (PKI / audit-log / role-admin endpoints reached by forbidden roles): ${md.length}${md.length ? ' → ' + md.slice(0, 20).join(' ; ') : ''}`);
    expect(md).toEqual([]);
  });

  it('TC-NFR3-AC-04f Oracle actor-role duyệt tay phủ đủ mọi endpoint có @AllowActorRoles (và ngược lại)', () => {
    const withMeta = inv.endpoints.filter((e) => e.actorRoles !== undefined).map((e) => e.id).sort();
    rc.detail(`endpoints with @AllowActorRoles: ${withMeta.length}; oracle entries: ${Object.keys(ACTOR_ROLE_ORACLE).length}`);
    expect(Object.keys(ACTOR_ROLE_ORACLE).sort()).toEqual(withMeta);
  });

  it('TC-NFR3-AC-04g Cell thoả ngưỡng: 1,421/1,421 ô đúng', () => {
    const s = scoreMatrix(cells);
    rc.detail(`score: ${JSON.stringify(s)}; correct ${s.correct}/${s.total}; threshold met: ${meetsThreshold(s.correct, s.total)}`);
    expect(meetsThreshold(s.correct, s.total)).toBe(true);
    expect(s.total).toBe(EXPECTED_CELLS);
  });

  it('TC-NFR3-AC-06 Hàm đánh giá: 1,421/1,421 đạt; 1,420/1,421 không đạt; tập rỗng không đạt', () => {
    rc.detail(`meetsThreshold(${EXPECTED_CELLS},${EXPECTED_CELLS})=${meetsThreshold(EXPECTED_CELLS, EXPECTED_CELLS)} (expect true); (${EXPECTED_CELLS - 1},${EXPECTED_CELLS})=${meetsThreshold(EXPECTED_CELLS - 1, EXPECTED_CELLS)} (expect false); (0,0)=${meetsThreshold(0, 0)} (expect false)`);
    expect(meetsThreshold(EXPECTED_CELLS, EXPECTED_CELLS)).toBe(true);
    expect(meetsThreshold(EXPECTED_CELLS - 1, EXPECTED_CELLS)).toBe(false);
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
      rc.detail(`fake controller: 3 endpoints (x: permission w/o guard, y: permission + guard, z: actor-role w/o guard); caught: ${caught.join(', ') || '(none)'}`);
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
        rc.detail(`PermissionsGuard removed: sampled controllers ${sample.length}, endpoints ${eps.length}, cells ${bad.length}, false-allow ${fa} (expect > 0)`);
        expect(fa).toBeGreaterThan(0);
        // đối chứng: cùng mẫu với guard thật → 0 false-allow
        const good = await buildMatrixApp({ controllers: sample, grants });
        try {
          const g = await runMatrix(good, eps, grants);
          rc.detail(`control with real guard: cells ${g.length}, false-allow ${scoreMatrix(g).falseAllow} (expect 0)`);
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
