import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModuleBuilder } from '@nestjs/testing';
import * as request from 'supertest';
import { AppModule } from '../../../src/app.module';

export const API_PREFIX = '/api/v1';

/**
 * Boot nguyên AppModule thật (DB + Redis thật), cấu hình giống src/main.ts.
 * `configure` (tuỳ chọn) cho phép thay đúng các "cổng" ngoại vi không có trong CI (vd. dịch vụ AI ECG bằng Python)
 * bằng test double, các spec cũ không truyền thì hành vi không đổi.
 */
export async function createE2EApp(
  configure?: (builder: TestingModuleBuilder) => TestingModuleBuilder,
): Promise<INestApplication> {
  let builder = Test.createTestingModule({ imports: [AppModule] });
  if (configure) builder = configure(builder);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  return app;
}

/** Ký access token đúng cấu trúc JwtStrategy cần ({ sub, email }) — đi qua JwtAuthGuard + PermissionsGuard thật. */
export function signToken(app: INestApplication, user: { userId: string; email: string }): string {
  return app.get(JwtService).sign({ sub: user.userId, email: user.email }, { expiresIn: '1h' });
}

export type TestResponse = request.Response;

/** Client mỏng quanh supertest: tự thêm prefix /api/v1 và Bearer token. */
export function client(app: INestApplication, token?: string) {
  const server = app.getHttpServer();
  const withAuth = (req: request.Test) => (token ? req.set('Authorization', `Bearer ${token}`) : req);
  return {
    get: (url: string) => withAuth(request(server).get(API_PREFIX + url)),
    post: (url: string, body: object = {}) => withAuth(request(server).post(API_PREFIX + url)).send(body),
    put: (url: string, body: object = {}) => withAuth(request(server).put(API_PREFIX + url)).send(body),
    patch: (url: string, body: object = {}) => withAuth(request(server).patch(API_PREFIX + url)).send(body),
    /** multipart/form-data: dùng cho upload tệp (ECG, ảnh X-quang). Trả về Test để tự .field()/.attach(). */
    multipart: (url: string) => withAuth(request(server).post(API_PREFIX + url)),
  };
}

/** Khẳng định response 2xx; nếu lỗi thì in cả body để nhìn log CI là biết bước nào hỏng. */
export function expectSuccess(res: TestResponse, label: string): any {
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`[${label}] HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  }
  return res.body;
}
