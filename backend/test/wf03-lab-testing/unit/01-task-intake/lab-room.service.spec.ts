/**
 * WF-03 · Danh mục phòng cận lâm sàng và phân công KTV theo phòng.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { LabRoomService } from '../../../../src/modules/lab-test/lab-room-catalog/lab-room.service';
import { ACTOR_ROLE } from '../../../../src/common/constants/actor-role.constant';
import { actorRoleMock, createPrismaMock } from '../../support/mocks';

describe('WF-03 / Task intake — LabRoomService', () => {
    let prisma: any, roles: any, service: LabRoomService;

    beforeEach(() => {
        prisma = createPrismaMock();
        roles = actorRoleMock();
        service = new LabRoomService(prisma, roles);
        prisma.diagnosticRoom.findUnique.mockResolvedValue({ diagnosticRoomId: 'r1' });
    });

    it('assignStaff: ADMIN phân công LAB_STAFF bằng upsert (idempotent), không lộ passwordHash', async () => {
        await service.assignStaff('r1', { userId: 'tech' }, 'admin');
        expect(roles.assertActorRole.mock.calls).toEqual([
            ['admin', [ACTOR_ROLE.ADMIN]],
            ['tech', [ACTOR_ROLE.LAB_STAFF]],
        ]);
        const args = prisma.diagnosticStaffRoomAssignment.upsert.mock.calls[0][0];
        expect(args.create).toEqual({ userId: 'tech', diagnosticRoomId: 'r1', isPrimary: true });
        expect(args.include.user.select).not.toHaveProperty('passwordHash');
    });

    it('assignStaff: phòng không tồn tại -> 404', async () => {
        prisma.diagnosticRoom.findUnique.mockResolvedValue(null);
        await expect(service.assignStaff('r1', { userId: 'tech' }, 'admin')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('assignStaff: người được gán không phải LAB_STAFF -> 400', async () => {
        roles.assertActorRole.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('sai vai trò'));
        await expect(service.assignStaff('r1', { userId: 'nurse' }, 'admin')).rejects.toBeInstanceOf(BadRequestException);
        expect(prisma.diagnosticStaffRoomAssignment.upsert).not.toHaveBeenCalled();
    });

    it('removeStaff: chưa phân công -> 404; đã phân công -> xoá', async () => {
        prisma.diagnosticStaffRoomAssignment.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({});
        await expect(service.removeStaff('r1', 'tech', 'admin')).rejects.toBeInstanceOf(NotFoundException);
        await expect(service.removeStaff('r1', 'tech', 'admin')).resolves.toEqual({ diagnosticRoomId: 'r1', userId: 'tech', removed: true });
    });

    it.each([[{ userId: 'tech' }, true], [null, false]])('isStaffAssignedToRoom(%j) -> %s', async (row, expected) => {
        prisma.diagnosticStaffRoomAssignment.findUnique.mockResolvedValue(row);
        await expect(service.isStaffAssignedToRoom('tech', 'r1')).resolves.toBe(expected);
    });

    it('listActive: chỉ phòng đang hoạt động, lọc theo modality', async () => {
        await service.listActive('ecg');
        expect(prisma.diagnosticRoom.findMany.mock.calls[0][0].where).toEqual({ isActive: true, modality: 'ecg' });
    });
});
