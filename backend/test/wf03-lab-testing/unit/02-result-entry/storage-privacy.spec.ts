import { buildPublicReadPolicy, PUBLIC_READ_PREFIXES } from '../../../../src/common/configs/upload.config';

describe('bucket policy — ảnh y khoa không còn công khai', () => {
    it('chỉ cho đọc công khai các prefix được liệt kê, không dùng wildcard toàn bucket', () => {
        const policy = buildPublicReadPolicy('app-uploads');
        const resources = policy.Statement[0].Resource;
        expect(resources).toEqual(PUBLIC_READ_PREFIXES.map((p) => `arn:aws:s3:::app-uploads/${p}/*`));
        expect(resources).not.toContain('arn:aws:s3:::app-uploads/*');
        expect(resources.some((r) => r.includes('diagnostic-attachments'))).toBe(false);
        expect(resources.some((r) => r.includes('ecg'))).toBe(false);
    });
});
