/**
 * WF-03 · Tệp đính kèm kết quả: kiểm tra nội dung tệp (magic bytes), thêm/xoá/xem, khoá sau khi ký.
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { minioClient } from '../../../../src/common/configs/upload.config';
import { assertFileSignature, diagnosticUploadConfig, isExternalUrl } from '../../../../src/modules/lab-test/lab-result-entry/diagnostic-upload.config';
import { draft, setup } from './result-service.fixtures';

const bytes = (head: number[] | string, offset = 0) => {
    const buf = Buffer.alloc(200, 0x20);
    Buffer.from(head as any).copy(buf, offset);
    return buf;
};
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const file = (mimetype: string, buffer: Buffer) => ({ mimetype, buffer, originalname: 'f.bin', size: buffer.length }) as Express.Multer.File;

describe('WF-03 / Result entry — assertFileSignature', () => {
    it.each([
        ['image', 'image/jpeg', bytes(JPEG)],
        ['image', 'image/png', bytes(PNG)],
        ['pdf', 'application/pdf', bytes('%PDF-1.7')],
        ['dicom', 'application/dicom', bytes('DICM', 128)],
        ['video', 'video/mp4', bytes('ftyp', 4)],
        ['raw_export', 'application/octet-stream', bytes('abc')],
        ['raw_export', 'text/csv', bytes('I,II')],
    ])('chấp nhận %s / %s', (fileType, mime, buf) => {
        expect(() => assertFileSignature(file(mime, buf), fileType)).not.toThrow();
    });

    it.each([
        ['nội dung không khớp MIME', 'image', 'image/png', bytes(JPEG)],
        ['fileType không khớp MIME', 'video', 'image/png', bytes(PNG)],
        ['DICOM thiếu DICM', 'dicom', 'application/octet-stream', bytes('abc')],
        ['octet-stream cho ảnh', 'other', 'application/octet-stream', bytes('abc')],
        ['CSV chứa byte nhị phân', 'raw_export', 'text/csv', bytes([0x00])],
        ['tệp thực thi giả CSV', 'raw_export', 'text/csv', bytes('MZ')],
        ['script shebang', 'raw_export', 'text/csv', bytes('#!/bin/sh')],
        ['quá nhỏ', 'image', 'image/png', Buffer.from(PNG)],
        ['MIME lạ', 'other', 'text/html', bytes('<html>')],
    ])('từ chối: %s', (_label, fileType, mime, buf) => {
        expect(() => assertFileSignature(file(mime, buf), fileType)).toThrow(BadRequestException);
    });

    it('multer fileFilter chỉ nhận MIME trong danh sách', () => {
        const cb = jest.fn();
        diagnosticUploadConfig.fileFilter(null, file('application/pdf', bytes('%PDF-')), cb);
        diagnosticUploadConfig.fileFilter(null, file('application/x-msdownload', bytes('MZ')), cb);
        expect(cb.mock.calls[0]).toEqual([null, true]);
        expect(cb.mock.calls[1]).toEqual([expect.any(BadRequestException), false]);
    });

    it.each([['https://x/y', true], ['HTTP://x', true], ['diagnostic-results/a.png', false]])('isExternalUrl(%s) = %s', (url, expected) => {
        expect(isExternalUrl(url)).toBe(expected);
    });
});

describe('WF-03 / Result entry — attachments', () => {
    let ctx: ReturnType<typeof setup>, put: jest.SpyInstance, presign: jest.SpyInstance;

    beforeEach(() => {
        ctx = setup();
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(draft());
        ctx.prisma.diagnosticResultAttachment.create.mockImplementation(async ({ data }: any) => ({ attachmentId: 'a1', ...data }));
        put = jest.spyOn(minioClient, 'putObject').mockResolvedValue(undefined as never);
        presign = jest.spyOn(minioClient, 'presignedGetObject').mockResolvedValue('https://signed');
    });
    afterEach(() => {
        put.mockRestore();
        presign.mockRestore();
    });

    it('upload tệp -> lưu storage, role mặc định primary, huỷ Complete', async () => {
        const row = await ctx.service.addAttachment('res1', { fileType: 'image', metadata: '{"view":"A4C"}' } as any, 'tech', file('image/png', bytes(PNG)));
        expect(put).toHaveBeenCalled();
        expect(row).toMatchObject({ attachmentRole: 'primary', metadata: { view: 'A4C' }, sizeBytes: BigInt(200) });
        expect((row as any).fileUrl).toContain('diagnostic-attachments/res1/');
        expect(ctx.prisma.diagnosticResult.update).toHaveBeenCalledWith({
            where: { resultId: 'res1' },
            data: { completedAt: null, completedByUserId: null },
        });
    });

    it.each([
        ['không file, không fileUrl', { fileType: 'image' }],
        ['metadata không phải JSON', { fileType: 'image', fileUrl: 'x', metadata: '{' }],
    ])('%s -> 400', async (_label, dto) => {
        await expect(ctx.service.addAttachment('res1', dto as any, 'tech')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('kết quả đã ký: không thêm, không xoá được', async () => {
        ctx.prisma.diagnosticResult.findUnique.mockResolvedValue(draft({ signedAt: new Date() }));
        ctx.prisma.diagnosticResultAttachment.findUnique.mockResolvedValue({ attachmentId: 'a1', resultId: 'res1' });
        await expect(ctx.service.addAttachment('res1', { fileType: 'image', fileUrl: 'x' } as any, 'tech')).rejects.toBeInstanceOf(ConflictException);
        await expect(ctx.service.deleteAttachment('a1', 'tech')).rejects.toBeInstanceOf(ConflictException);
        expect(ctx.prisma.diagnosticResultAttachment.delete).not.toHaveBeenCalled();
    });

    it('xoá tệp -> huỷ Complete', async () => {
        ctx.prisma.diagnosticResultAttachment.findUnique.mockResolvedValue({ attachmentId: 'a1', resultId: 'res1' });
        await expect(ctx.service.deleteAttachment('a1', 'tech')).resolves.toEqual({ deleted: true, attachmentId: 'a1', resultId: 'res1' });
    });

    it('danh sách tệp: object key được presign, URL ngoài giữ nguyên', async () => {
        ctx.prisma.diagnosticResultAttachment.findMany.mockResolvedValue([{ fileUrl: 'k/a.png' }, { fileUrl: 'https://pacs/x' }]);
        await expect(ctx.service.listAttachments('res1', 'doc')).resolves.toEqual([
            { fileUrl: 'k/a.png', accessUrl: 'https://signed', accessUrlExpiresInSeconds: 900 },
            { fileUrl: 'https://pacs/x', accessUrl: 'https://pacs/x', accessUrlExpiresInSeconds: null },
        ]);
    });

    it('tệp không tồn tại -> 404', async () => {
        ctx.prisma.diagnosticResultAttachment.findUnique.mockResolvedValue(null);
        await expect(ctx.service.getAttachmentAccessUrl('a9', 'doc')).rejects.toBeInstanceOf(NotFoundException);
        await expect(ctx.service.deleteAttachment('a9', 'tech')).rejects.toBeInstanceOf(NotFoundException);
    });
});
