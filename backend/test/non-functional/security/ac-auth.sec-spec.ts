import { Controller, Get, INestApplication, UnauthorizedException, UseGuards } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { createHmac } from 'crypto';
import * as request from 'supertest';
import { JwtAuthGuard } from '../../../src/common/guards/jwt-auth.guard';
import { JwtStrategy } from '../../../src/modules/identity-access/auth/strategies/jwt.strategy';
import { LoginService } from '../../../src/modules/identity-access/auth/login/login.service';
import { SessionService } from '../../../src/modules/identity-access/auth/session/session.service';
import { TokenService } from '../../../src/modules/identity-access/auth/token/token.service';
import { ZaloBotWebhookController } from '../../../src/modules/platform/notification/zalo-bot-webhook.controller';
import { PayOsPaymentGatewayAdapter } from '../../../src/modules/payment/payment/ports/payment-gateway.port';
import { ResultCollector } from './helpers/results';

const rc = new ResultCollector('ac-auth');
const SECRET = process.env.JWT_SECRET as string;
const REFRESH_SECRET = 'nfr3-test-refresh-secret';

@Controller('nfr-probe')
class ProbeController {
  @Get()
  @UseGuards(JwtAuthGuard)
  probe() {
    return { ok: true };
  }
}

describe('NFR-3 / M1 Access control — xác thực JWT/session thật (AC-05) và webhook công khai (AC-08)', () => {
  const jwt = new JwtService({ secret: SECRET });
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const users = new Map<string, any>([
    ['u-active', { userId: 'u-active', email: 'a@nfr.test', status: 'active', role: { rolePermissions: [{ permission: { permissionCode: 'user:read:own' } }] } }],
    ['u-inactive', { userId: 'u-inactive', email: 'i@nfr.test', status: 'inactive', role: { rolePermissions: [] } }],
  ]);
  const userService: any = {
    findByIdWithPermissions: async (id: string) => users.get(id) ?? null,
    findById: async (id: string) => users.get(id) ?? null,
  };
  let app: INestApplication;
  const results: { name: string; status: number; ok: boolean }[] = [];

  beforeAll(async () => {
    new JwtStrategy({ getOrThrow: () => SECRET } as any, userService); // đăng ký strategy 'jwt' với passport
    const mod = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
    const passed = results.filter((r) => r.ok).length;
    rc.metric('M1_auth', { jwtCases: results.length, jwtPassed: passed });
    rc.flush();
  });

  const call = async (name: string, token: string | null, expected: number) => {
    let r = request(app.getHttpServer()).get('/nfr-probe');
    if (token !== null) r = r.set('Authorization', `Bearer ${token}`);
    const res = await r;
    results.push({ name, status: res.status, ok: res.status === expected });
    rc.detail(`case '${name}': HTTP ${res.status} (expected ${expected}) → ${res.status === expected ? 'OK' : 'MISMATCH'}`);
    expect({ name, status: res.status }).toEqual({ name, status: expected });
  };

  it('TC-NFR3-AC-05a token hợp lệ → 200 (đối chứng dương)', () => call('valid', jwt.sign({ sub: 'u-active', email: 'a@nfr.test' }, { expiresIn: 60 }), 200));
  it('TC-NFR3-AC-05b không có header → 401', () => call('no-header', null, 401));
  it('TC-NFR3-AC-05c token hết hạn → 401', () => call('expired', jwt.sign({ sub: 'u-active', email: 'a' }, { expiresIn: -30 }), 401));
  it('TC-NFR3-AC-05d chữ ký sai (khác secret) → 401', () => call('bad-signature', new JwtService({ secret: 'another-secret' }).sign({ sub: 'u-active', email: 'a' }, { expiresIn: 60 }), 401));
  it('TC-NFR3-AC-05e payload bị sửa sau khi ký → 401', () => {
    const [h, , s] = jwt.sign({ sub: 'u-inactive', email: 'a' }, { expiresIn: 60 }).split('.');
    return call('tampered-payload', `${h}.${b64({ sub: 'u-active', email: 'a', exp: 4102444800 })}.${s}`, 401);
  });
  it('TC-NFR3-AC-05f alg=none → 401', () => call('alg-none', `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'u-active', email: 'a', exp: 4102444800 })}.`, 401));
  it('TC-NFR3-AC-05g user không tồn tại → 401', () => call('unknown-user', jwt.sign({ sub: 'ghost', email: 'g' }, { expiresIn: 60 }), 401));
  it('TC-NFR3-AC-05h user inactive → 401', () => call('inactive-user', jwt.sign({ sub: 'u-inactive', email: 'i' }, { expiresIn: 60 }), 401));
  it('TC-NFR3-AC-05i chuỗi rác → 401', () => call('garbage', 'not.a.jwt', 401));
  it('TC-NFR3-AC-05j refresh token (secret riêng) dùng làm access token → 401', () =>
    call('refresh-as-access', new JwtService({ secret: REFRESH_SECRET }).sign({ sub: 'u-active' }, { expiresIn: 60 }), 401));

  describe('TC-NFR3-AC-05k refresh-token (acceptance F-02)', () => {
    let sessions: Map<string, any>;
    let login: LoginService;
    let token: TokenService;
    const prisma = () => ({
      userSession: {
        upsert: async ({ where, create, update }: any) => {
          const cur = sessions.get(where.userId);
          const row = cur ? { ...cur, ...update } : { ...create };
          sessions.set(where.userId, row);
          return row;
        },
        findUnique: async ({ where }: any) => sessions.get(where.userId) ?? null,
        update: async ({ where, data }: any) => {
          const row = { ...sessions.get(where.userId), ...data };
          sessions.set(where.userId, row);
          return row;
        },
      },
    });
    beforeEach(() => {
      sessions = new Map();
      const cfg: any = { getOrThrow: (k: string) => (k === 'REFRESH_TOKEN_SECRET' ? REFRESH_SECRET : SECRET) };
      token = new TokenService(new JwtService({ secret: SECRET }), cfg);
      const sec: any = { getConfig: async () => ({ accessTokenTtlMins: 15, refreshTokenTtlHours: 24, maxSessionHours: 8 }) };
      login = new LoginService(userService, new SessionService(prisma() as any), sec, token);
    });
    const open = async (userId = 'u-active') => {
      const rt = token.signRefreshToken(userId, 24);
      await new SessionService(prisma() as any).createSession(userId, rt, 8).then((row) => sessions.set(userId, row));
      return rt;
    };
    const rejects = async (name: string, fn: () => Promise<unknown>) => {
      let status = 0;
      try {
        await fn();
        status = 200;
      } catch (e) {
        status = e instanceof UnauthorizedException ? 401 : 500;
      }
      results.push({ name, status, ok: status === 401 });
      rc.detail(`refresh case '${name}': ${status} (expected 401) → ${status === 401 ? 'OK' : 'MISMATCH'}`);
      expect({ name, status }).toEqual({ name, status: 401 });
    };

    it('refresh hợp lệ → cấp token mới', async () => {
      const rt = await open();
      await expect(login.refreshToken({ refreshToken: rt } as any)).resolves.toBeDefined();
      rc.detail("refresh case 'valid': new token pair issued (expected success)");
    });
    it('session không tồn tại → 401', async () => {
      const rt = token.signRefreshToken('u-active', 24);
      await rejects('refresh-no-session', () => login.refreshToken({ refreshToken: rt } as any));
    });
    it('session đã revoke → 401', async () => {
      const rt = await open();
      sessions.set('u-active', { ...sessions.get('u-active'), revokedAt: new Date() });
      await rejects('refresh-revoked', () => login.refreshToken({ refreshToken: rt } as any));
    });
    it('session hết hạn (session limit) → 401', async () => {
      const rt = await open();
      sessions.set('u-active', { ...sessions.get('u-active'), expiredAt: new Date(Date.now() - 1000) });
      await rejects('refresh-expired-session', () => login.refreshToken({ refreshToken: rt } as any));
    });
    it('refresh token đã bị xoay vòng (replay token cũ) → 401', async () => {
      const rt = await open();
      sessions.set('u-active', { ...sessions.get('u-active'), refreshTokenHash: await bcrypt.hash('other', 4) });
      await rejects('refresh-replayed', () => login.refreshToken({ refreshToken: rt } as any));
    });
    it('refresh token ký bằng secret của access token → 401', async () => {
      await open();
      const forged = new JwtService({ secret: SECRET }).sign({ sub: 'u-active' }, { expiresIn: 60 });
      await rejects('refresh-wrong-secret', () => login.refreshToken({ refreshToken: forged } as any));
    });
    it('refresh token hết hạn (JWT exp) → 401', async () => {
      const old = new JwtService({ secret: REFRESH_SECRET }).sign({ sub: 'u-active' }, { expiresIn: -30 });
      await rejects('refresh-expired-jwt', () => login.refreshToken({ refreshToken: old } as any));
    });
    it('user bị vô hiệu hoá → 401', async () => {
      const rt = await open('u-inactive');
      await rejects('refresh-inactive-user', () => login.refreshToken({ refreshToken: rt } as any));
    });
  });

  describe('TC-NFR3-AC-08 Webhook công khai tự xác thực', () => {
    const zalo = (secret?: string) =>
      new ZaloBotWebhookController({ get: (k: string) => (k === 'ZALO_BOT_WEBHOOK_SECRET' ? secret : undefined) } as any, { handleIncomingText: async () => undefined, handleUnsupported: async () => undefined } as any);

    it('Zalo webhook: đã đặt secret → thiếu/sai header bị 401, đúng header được qua', async () => {
      const c = zalo('s3cret');
      await expect(c.handle({}, undefined)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(c.handle({}, 'wrong')).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(c.handle({}, 's3cret')).resolves.toEqual({ ok: true });
      rc.detail('secret set: header missing → 401; header wrong → 401; header correct → {ok:true}');
    });

    it('Zalo webhook: CHƯA đặt secret → KHÔNG được nhận request ẩn danh (fail-closed)', async () => {
      let accepted = true;
      try {
        await zalo(undefined).handle({ message: { chat: { id: 'x' }, text: 'hello' } }, undefined);
      } catch {
        accepted = false;
      }
      if (accepted) {
        rc.finding({
          id: 'DEF-AC-WH-01',
          severity: 'high',
          metric: 'M1',
          target: 'POST /api/v1/zalo-bot/webhook',
          description: 'Fail-open: khi ZALO_BOT_WEBHOOK_SECRET chưa đặt, handler bỏ qua xác thực (`if (expected && secret !== expected)`) và nhận mọi request ẩn danh',
          repro: 'new ZaloBotWebhookController(config{}, link).handle(body, undefined)  (TC-NFR3-AC-08)',
        });
      }
      rc.detail(`Zalo webhook, secret NOT set: anonymous request accepted = ${accepted} (expected false → fail-closed)`);
      expect(accepted).toBe(false);
    });

    const adapter = (key?: string) => new PayOsPaymentGatewayAdapter({ get: (k: string) => (k === 'PAYOS_CHECKSUM_KEY' ? key : undefined) } as any);
    const data = { orderCode: 123, amount: 50000, description: 'NFR', code: '00' };
    const hmac = (key: string) => createHmac('sha256', key).update(Object.keys(data).sort().map((k) => `${k}=${(data as any)[k]}`).join('&')).digest('hex');

    it('PayOS webhook: signature đúng được chấp nhận; thiếu/sai/bị sửa dữ liệu bị từ chối', () => {
      const a = adapter('payos-key');
      rc.detail(`PayOS verify: correct=${a.verifyWebhookSignature(data, hmac('payos-key'))} (true), empty=${a.verifyWebhookSignature(data, '')} (false), other key=${a.verifyWebhookSignature(data, hmac('other-key'))} (false), tampered amount=${a.verifyWebhookSignature({ ...data, amount: 1 }, hmac('payos-key'))} (false)`);
      expect(a.verifyWebhookSignature(data, hmac('payos-key'))).toBe(true);
      expect(a.verifyWebhookSignature(data, '')).toBe(false);
      expect(a.verifyWebhookSignature(data, hmac('other-key'))).toBe(false);
      expect(a.verifyWebhookSignature({ ...data, amount: 1 }, hmac('payos-key'))).toBe(false);
    });

    it('PayOS webhook: CHƯA đặt PAYOS_CHECKSUM_KEY → signature tính bằng khoá rỗng KHÔNG được chấp nhận (fail-closed)', () => {
      const accepted = adapter(undefined).verifyWebhookSignature(data, hmac(''));
      if (accepted) {
        rc.finding({
          id: 'DEF-AC-WH-02',
          severity: 'high',
          metric: 'M1',
          target: 'POST /api/v1/payments/bank-transfer/webhook',
          description: 'Fail-open: thiếu PAYOS_CHECKSUM_KEY thì khoá HMAC là chuỗi rỗng; kẻ tấn công tự tính chữ ký hợp lệ và xác nhận thanh toán giả',
          repro: 'new PayOsPaymentGatewayAdapter(config{}).verifyWebhookSignature(data, HMAC_SHA256("", payload))  (TC-NFR3-AC-08)',
        });
      }
      rc.detail(`PayOS webhook, PAYOS_CHECKSUM_KEY NOT set: HMAC("") signature accepted = ${accepted} (expected false → fail-closed)`);
      expect(accepted).toBe(false);
    });
  });
});
