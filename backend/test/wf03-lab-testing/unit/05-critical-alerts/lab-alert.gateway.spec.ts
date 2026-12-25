/**
 * WF-03 · Socket '/lab-alerts': xác thực JWT, phân quyền subscribe, đẩy cảnh báo đúng room encounter.
 */
import { LabAlertGateway } from '../../../../src/modules/lab-test/lab-anomaly/lab-alert.gateway';

const socket = (auth: Record<string, unknown> = {}, userId?: string) =>
    ({
        id: 's1', data: { userId }, handshake: { auth, headers: {}, address: '127.0.0.1' },
        join: jest.fn(), leave: jest.fn(), emit: jest.fn(), disconnect: jest.fn(),
    }) as any;

describe('WF-03 / Critical alerts — LabAlertGateway', () => {
    let jwt: any, roles: any, audit: any, gateway: LabAlertGateway, emit: jest.Mock, to: jest.Mock;

    beforeEach(() => {
        jwt = { verifyAsync: jest.fn().mockResolvedValue({ sub: 'doc' }) };
        roles = { assertActorRole: jest.fn() };
        audit = { record: jest.fn() };
        gateway = new LabAlertGateway(jwt, roles, audit);
        emit = jest.fn();
        to = jest.fn(() => ({ emit }));
        gateway.server = { to } as any;
    });

    it('token hợp lệ (kể cả "Bearer ...") -> lưu userId', async () => {
        const client = socket({ token: 'Bearer abc' });
        await gateway.handleConnection(client);
        expect(jwt.verifyAsync).toHaveBeenCalledWith('abc');
        expect(client.data.userId).toBe('doc');
    });

    it.each([['thiếu token', {}], ['token sai', { token: 'bad' }]])('%s -> ngắt kết nối', async (_label, auth) => {
        jwt.verifyAsync.mockRejectedValue(new Error('invalid'));
        const client = socket(auth);
        await gateway.handleConnection(client);
        expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('bác sĩ subscribe -> join room encounter:{id} và ghi audit', async () => {
        const client = socket({}, 'doc');
        await expect(gateway.handleSubscribe(client, { encounterId: 'e1' })).resolves.toEqual({ status: 'subscribed', encounterId: 'e1' });
        expect(client.join).toHaveBeenCalledWith('encounter:e1');
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
    });

    it.each([['chưa xác thực', undefined], ['vai trò bệnh nhân', 'patient']])('%s -> forbidden', async (_label, userId) => {
        roles.assertActorRole.mockRejectedValue(new Error('forbidden'));
        const client = socket({}, userId);
        await expect(gateway.handleSubscribe(client, { encounterId: 'e1' })).resolves.toEqual({ status: 'forbidden' });
        expect(client.join).not.toHaveBeenCalled();
    });

    it('encounterId không hợp lệ -> error', async () => {
        await expect(gateway.handleSubscribe(socket({}, 'doc'), {})).resolves.toMatchObject({ status: 'error' });
        expect(gateway.handleUnsubscribe(socket(), { encounterId: 'x'.repeat(65) })).toMatchObject({ status: 'error' });
    });

    it('đẩy cảnh báo chỉ số và ECG vào đúng room', () => {
        gateway.pushAlertUpdate({ encounterId: 'e1' } as any);
        gateway.pushEcgAlertUpdate({ encounterId: 'e2' } as any);
        expect(to.mock.calls.map(([room]) => room)).toEqual(['encounter:e1', 'encounter:e2']);
        expect(emit.mock.calls.map(([event]) => event)).toEqual(['lab-alert-update', 'ecg-alert-update']);
    });
});
