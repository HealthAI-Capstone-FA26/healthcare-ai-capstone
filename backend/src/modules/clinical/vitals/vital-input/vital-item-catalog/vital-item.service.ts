import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../../../../prisma/prisma.service';

/**
 * Danh mục chỉ số sinh hiệu / thể trạng đang active — giao diện điều dưỡng dùng để
 * dựng động các trường nhập liệu (tên hiển thị, đơn vị) thay vì hardcode ở frontend.
 */
@Injectable()
export class VitalItemService {
    constructor(private readonly prisma: PrismaService) { }

    async listActive() {
        return this.prisma.vitalSignItem.findMany({
            where: { isActive: true },
            orderBy: { itemName: 'asc' },
        });
    }

    async listActiveThresholds() {
        const rows = await this.prisma.vitalSignThreshold.findMany({
            where: {
                isActive: true,
                item: { isActive: true },
            },
            include: {
                item: {
                    select: {
                        itemId: true,
                        itemCode: true,
                        itemName: true,
                        loincCode: true,
                        unit: true,
                        isCalculated: true,
                    },
                },
            },
            orderBy: [
                { item: { itemName: 'asc' } },
                { ageMin: 'asc' },
                { gender: 'asc' },
            ],
        });

        return rows.map((row) => ({
            vitalThresholdId: row.vitalThresholdId,
            itemId: row.itemId,
            itemCode: row.item.itemCode,
            itemName: row.item.itemName,
            loincCode: row.item.loincCode,
            unit: row.item.unit,
            isCalculated: row.item.isCalculated,
            ageMin: row.ageMin,
            ageMax: row.ageMax,
            gender: row.gender,
            minNormal: Number(row.minNormal),
            maxNormal: Number(row.maxNormal),
            effectiveFrom: row.effectiveFrom,
            sourceReference: row.sourceReference,
        }));
    }
}
