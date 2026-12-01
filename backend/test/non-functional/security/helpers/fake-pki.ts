import * as forge from 'node-forge';
import { DoctorCertificateService } from '../../../../src/modules/pharmacy/pki/doctor-certificate.service';
import { PkiAuthorityService } from '../../../../src/modules/pharmacy/pki/pki-authority.service';
import { generateRsaKeyPair, toForgePrivateKey } from '../../../../src/modules/pharmacy/pki/pki-x509.util';

/** Prisma giả in-memory cho 2 bảng có cột private key + bác sĩ. Mọi dữ liệu `create` được giữ lại để quét. */
export function makeFakePkiPrisma(doctorCount = 1) {
  const authorities: any[] = [];
  const certs: any[] = [];
  const doctors = Array.from({ length: doctorCount }, (_, i) => ({
    doctorId: `d${i + 1}`,
    userId: `u${i + 1}`,
    doctorCode: `BS${String(i + 1).padStart(3, '0')}`,
    fullName: `Bác sĩ NFR ${i + 1}`,
    specialization: 'cardiology',
    licenseNumber: `CCHN-${i + 1}`,
    isActive: true,
    user: { email: `bs${i + 1}@nfr.test` },
  }));
  const match = (row: any, where: any) =>
    Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('lte' in v) return row[k] <= v.lte;
        if ('gte' in v) return row[k] >= v.gte;
        return true;
      }
      return row[k] === v;
    });
  // Prisma thật tôn trọng `select`; fake cũng phải vậy để không tạo false-leak giả.
  const project = (row: any, select?: Record<string, boolean>) =>
    !row || !select ? row : Object.fromEntries(Object.entries(select).filter(([, v]) => v).map(([k]) => [k, row[k]]));
  const table = (rows: any[], idKey: string) => ({
    findFirst: async ({ where, select }: any = {}) => project(rows.filter((r) => match(r, where)).slice(-1)[0] ?? null, select),
    findUnique: async ({ where, select }: any) => project(rows.find((r) => match(r, where)) ?? null, select),
    findMany: async ({ where, select }: any = {}) => rows.filter((r) => match(r, where)).map((r) => project(r, select)),
    create: async ({ data }: any) => {
      const row = { [idKey]: `id-${rows.length + 1}`, status: 'active', createdAt: new Date(), revokedAt: null, chainPem: null, ...data };
      rows.push(row);
      return row;
    },
    update: async ({ where, data }: any) => Object.assign(rows.find((r) => match(r, where)), data),
  });
  const prisma: any = {
    pkiAuthority: table(authorities, 'authorityId'),
    doctorCertificate: table(certs, 'certificateId'),
    doctor: { findUnique: async ({ where }: any) => doctors.find((d) => d.doctorId === where.doctorId) ?? null },
    $executeRaw: async () => 0,
    $transaction: async (fn: any) => fn(prisma),
  };
  return { prisma, doctors, certs, authorities };
}

export interface KeyVault {
  encrypt(p: string): string;
  decrypt(b: string): string;
}

export interface WritePathStats {
  path: 'issue' | 'import-p12' | 'root-ca';
  stored: string[]; // giá trị cột encryptedPrivateKey đã ghi
  plaintextKeys: string[]; // PEM private key gốc (chỉ dùng để đối chiếu, không in ra)
  rows: any[];
}

const stripPem = (pem: string) => pem.replace(/-----[^-]+-----|\s+/g, '');

/** Chạy 3 đường ghi thật (cấp mới, import .p12, CA gốc) với vault truyền vào; thu cột encryptedPrivateKey. */
export async function exerciseWritePaths(vault: KeyVault, perPath: number): Promise<WritePathStats[]> {
  const out: WritePathStats[] = [];
  const capturePlain: string[] = [];

  // --- (1) cấp mới: DoctorCertificateService.issueForDoctor
  {
    const fake = makeFakePkiPrisma(perPath);
    const authorities = new PkiAuthorityService(fake.prisma, vault as any);
    const certSvc = new DoctorCertificateService(fake.prisma, authorities, vault as any);
    for (const d of fake.doctors) await certSvc.issueForDoctor(d.doctorId, 'admin');
    out.push({ path: 'issue', stored: fake.certs.map((c) => c.encryptedPrivateKey), plaintextKeys: [], rows: [...fake.certs, ...fake.authorities] });
  }

  // --- (2) import .p12: DoctorCertificateService.importPkcs12
  {
    const fake = makeFakePkiPrisma(perPath);
    const authorities = new PkiAuthorityService(fake.prisma, vault as any);
    const certSvc = new DoctorCertificateService(fake.prisma, authorities, vault as any);
    const root = await authorities.getOrCreateRootCa();
    const plains: string[] = [];
    for (const d of fake.doctors) {
      const { privateKeyPem, publicKeyPem } = await generateRsaKeyPair(2048);
      plains.push(privateKeyPem);
      const { cert } = await authorities.issueLeafCertificate({ publicKeyPem, commonName: d.fullName, validDays: 365, email: d.user.email });
      const p12Asn1 = forge.pkcs12.toPkcs12Asn1(toForgePrivateKey(privateKeyPem), [cert, root.cert], 'nfr-pass', { algorithm: '3des' });
      const p12 = Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), 'binary');
      await certSvc.importPkcs12(d.doctorId, p12, 'nfr-pass', 'admin');
    }
    capturePlain.push(...plains);
    out.push({ path: 'import-p12', stored: fake.certs.map((c) => c.encryptedPrivateKey), plaintextKeys: plains, rows: [...fake.certs, ...fake.authorities] });
  }

  // --- (3) CA gốc: PkiAuthorityService.getOrCreateRootCa (mỗi lần 1 DB mới)
  {
    const rows: any[] = [];
    const stored: string[] = [];
    for (let i = 0; i < Math.min(perPath, 3); i++) {
      const fake = makeFakePkiPrisma(1);
      await new PkiAuthorityService(fake.prisma, vault as any).getOrCreateRootCa();
      stored.push(...fake.authorities.map((a) => a.encryptedPrivateKey));
      rows.push(...fake.authorities);
    }
    out.push({ path: 'root-ca', stored, plaintextKeys: [], rows });
  }
  void capturePlain;
  void stripPem;
  return out;
}
