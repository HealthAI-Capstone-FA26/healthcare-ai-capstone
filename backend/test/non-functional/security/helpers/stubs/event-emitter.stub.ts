// @nestjs/event-emitter phát hành ESM nên Jest (CJS) không nạp được; thay bằng stub rỗng chỉ cho bộ test NFR.
export class EventEmitter2 {
  emit(): boolean {
    return true;
  }
  on(): this {
    return this;
  }
}
export const OnEvent = (): MethodDecorator => () => undefined;
export class EventEmitterModule {
  static forRoot() {
    return { module: EventEmitterModule };
  }
}
