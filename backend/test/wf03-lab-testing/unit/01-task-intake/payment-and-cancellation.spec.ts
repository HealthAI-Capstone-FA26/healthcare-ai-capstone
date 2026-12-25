/**
 * WF-03 · Cổng kiểm tra thanh toán và listener huỷ chỉ định ('order-item.cancelled' từ WF-02).
 */
import { DefaultPaymentVerificationAdapter } from '../../../../src/modules/lab-test/lab-task-intake/payment-verification.port';
import { LabTaskOrderCancellationListener } from '../../../../src/modules/lab-test/lab-task-intake/listeners/lab-task-order-cancellation.listener';
import { createPrismaMock } from '../../support/mocks';

describe('WF-03 / Task intake — DefaultPaymentVerificationAdapter', () => {
    it.each([
        ['cờ paymentVerified đã bật', { paymentVerified: true }, null, true],
        ['chưa bật cờ nhưng hoá đơn paid', { paymentVerified: false }, { invoice: { status: 'paid' } }, true],
        ['hoá đơn chưa trả', { paymentVerified: false }, { invoice: { status: 'pending' } }, false],
        ['chưa lập hoá đơn', { paymentVerified: false }, null, false],
    ])('%s', async (_label, task, invoiceItem, expected) => {
        const prisma = createPrismaMock();
        prisma.diagnosticTask.findUnique.mockResolvedValue(task);
        prisma.invoiceItem.findUnique.mockResolvedValue(invoiceItem);
        await expect(new DefaultPaymentVerificationAdapter(prisma).isOrderItemPaid('oi1')).resolves.toBe(expected);
    });
});

describe('WF-03 / Task intake — LabTaskOrderCancellationListener', () => {
    const event = { orderItemId: 'oi1', cancelledByUserId: 'doc-1', reason: 'đổi chỉ định' } as any;

    it('chuyển event huỷ xuống LabTaskService', async () => {
        const tasks = { applyCancellationFromOrder: jest.fn() };
        await new LabTaskOrderCancellationListener(tasks as any).handleOrderItemCancelled(event);
        expect(tasks.applyCancellationFromOrder).toHaveBeenCalledWith('oi1', 'doc-1', 'đổi chỉ định');
    });

    it('lỗi khi cascade được nuốt, không làm sập event loop', async () => {
        const tasks = { applyCancellationFromOrder: jest.fn().mockRejectedValue(new Error('db down')) };
        await expect(new LabTaskOrderCancellationListener(tasks as any).handleOrderItemCancelled(event)).resolves.toBeUndefined();
    });
});
