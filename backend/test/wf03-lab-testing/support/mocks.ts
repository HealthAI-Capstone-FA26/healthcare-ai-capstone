/** Tiện ích dùng chung cho unit test WF-03. Không chứa nghiệp vụ. */

type Delegate = Record<string, jest.Mock>;

/**
 * PrismaService giả: mọi `prisma.<model>.<method>` là 1 jest.fn() được tạo khi truy cập lần đầu.
 * `$transaction` chạy callback với chính mock này (tx === prisma), hoặc Promise.all nếu nhận mảng.
 */
export function createPrismaMock(): any {
    const models = new Map<string, Delegate>();
    const root: any = {
        $transaction: jest.fn(async (arg: any) => (typeof arg === 'function' ? arg(proxy) : Promise.all(arg))),
        $queryRaw: jest.fn(),
        $executeRaw: jest.fn(),
    };
    const proxy: any = new Proxy(root, {
        get(target, key: string) {
            if (key in target) return target[key];
            if (key === 'then' || typeof key !== 'string') return undefined; // không phải thenable
            if (!models.has(key)) {
                const fns: Delegate = {};
                models.set(
                    key,
                    new Proxy(fns, {
                        get(t, method: string) {
                            if (typeof method !== 'string' || method === 'then') return undefined;
                            return (t[method] ??= jest.fn());
                        },
                    }),
                );
            }
            return models.get(key);
        },
    });
    return proxy;
}

export const actorRoleMock = () => ({ assertActorRole: jest.fn().mockResolvedValue(undefined) });
export const emitterMock = () => ({ emit: jest.fn() });

/** Cho các event handler chạy nền kịp hoàn tất. */
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
