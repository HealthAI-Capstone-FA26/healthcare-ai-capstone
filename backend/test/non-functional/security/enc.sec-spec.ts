import { Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { createDecipheriv } from 'crypto';
import * as forge from 'node-forge';
import { DoctorCertificateService, toPublicCertificate } from '../../../src/modules/pharmacy/pki/doctor-certificate.service';
import { PkiAuthorityService } from '../../../src/modules/pharmacy/pki/pki-authority.service';
import { PkiKeyVaultService } from '../../../src/modules/pharmacy/pki/pki-key-vault.service';
import { PkiController } from '../../../src/modules/pharmacy/pki/pki.controller';
import { generateRsaKeyPair, toForgePrivateKey } from '../../../src/modules/pharmacy/pki/pki-x509.util';
import { exerciseWritePaths, makeFakePkiPrisma, WritePathStats } from './helpers/fake-pki';
import { SRC_ROOT } from './helpers/inventory';
import { ResultCollector } from './helpers/results';

const rc = new ResultCollector('enc');
const PER_PATH = 30; // >= 30 private key RSA cho mỗi đường ghi người dùng
const FORMAT_RE = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/;
const MASTER = () => Buffer.from(process.env.PKI_MASTER_KEY as string, 'hex');

/** Giải mã ĐỘC LẬP với vault, chỉ dùng node:crypto + tham số theo Commitment (AES-256-GCM, IV 12, tag 16). */
function independentDecrypt(blob: string, key = MASTER()): { plaintext: string; ivLen: number; tagLen: number } {
  const [v, iv, tag, ct] = blob.split('.');
  if (v !== 'v1') throw new Error('bad version');
  const ivB = Buffer.from(iv, 'base64url');
  const tagB = Buffer.from(tag, 'base64url');
  const d = createDecipheriv('aes-256-gcm', key, ivB);
  d.setAuthTag(tagB);
  const plaintext = Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  return { plaintext, ivLen: ivB.length, tagLen: tagB.length };
}

interface Stats {
  keysStored: number;
  formatOk: number;
  independentRoundTrip: number;
  plaintextLeaks: number;
  nullOrEmpty: number;
}

/** Đánh giá 1 tập đường ghi: định dạng AES-GCM, giải mã độc lập ra PEM private key, không còn PEM trong cột/hàng DB. */
function evaluate(paths: WritePathStats[]): Stats {
  const s: Stats = { keysStored: 0, formatOk: 0, independentRoundTrip: 0, plaintextLeaks: 0, nullOrEmpty: 0 };
  for (const p of paths) {
    for (const blob of p.stored) {
      s.keysStored++;
      if (!blob) {
        s.nullOrEmpty++;
        continue;
      }
      if (FORMAT_RE.test(blob)) s.formatOk++;
      try {
        const { plaintext, ivLen, tagLen } = independentDecrypt(blob);
        if (ivLen === 12 && tagLen === 16 && /-----BEGIN PRIVATE KEY-----/.test(plaintext)) s.independentRoundTrip++;
      } catch {
        /* không giải mã được độc lập → không tính round-trip */
      }
      if (/PRIVATE KEY/.test(blob)) s.plaintextLeaks++;
    }
    // quét toàn bộ hàng DB: không cột nào chứa PEM private key hoặc thân base64 của khoá import
    const dump = JSON.stringify(p.rows);
    if (/PRIVATE KEY/.test(dump)) s.plaintextLeaks++;
    for (const plain of p.plaintextKeys) {
      const body = plain.replace(/-----[^-]+-----|\s+/g, '').slice(0, 64);
      if (body && dump.includes(body)) s.plaintextLeaks++;
    }
  }
  return s;
}

describe('NFR-3 / M2 Encryption coverage (AES-256-GCM)', () => {
  jest.setTimeout(240000);
  let vault: PkiKeyVaultService;
  let paths: WritePathStats[];
  let stats: Stats;
  let tamper = { total: 0, detected: 0 };
  let ivCollisions = -1;
  const IV_SAMPLES = 10000;

  beforeAll(async () => {
    vault = new PkiKeyVaultService();
    paths = await exerciseWritePaths(vault, PER_PATH);
    stats = evaluate(paths);
  });
  afterAll(() => {
    rc.metric('M2', {
      columns: 2,
      writePaths: paths?.length ?? 0,
      ...(stats ?? {}),
      perPath: (paths ?? []).map((p) => ({ path: p.path, stored: p.stored.length })),
      tamperTotal: tamper.total,
      tamperDetected: tamper.detected,
      ivSamples: IV_SAMPLES,
      ivCollisions,
    });
    rc.flush();
  });

  it('TC-NFR3-ENC-01 Tham số: AES-256-GCM, khoá 32 byte, IV 12 byte, tag 16 byte, định dạng v1.iv.tag.ct (giải mã độc lập bằng node:crypto)', () => {
    expect(MASTER().length).toBe(32);
    const blob = vault.encrypt('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----');
    expect(blob).toMatch(FORMAT_RE);
    const r = independentDecrypt(blob);
    rc.detail(`master key: ${MASTER().length} bytes; IV: ${r.ivLen} bytes; auth tag: ${r.tagLen} bytes; blob format v1.iv.tag.ct: ${FORMAT_RE.test(blob)}; independent node:crypto decrypt OK: ${r.plaintext.includes('BEGIN PRIVATE KEY')}`);
    expect(r.ivLen).toBe(12);
    expect(r.tagLen).toBe(16);
    expect(r.plaintext).toContain('BEGIN PRIVATE KEY');
    expect(vault.decrypt(blob)).toBe(r.plaintext); // vault và node:crypto đồng thuận
  });

  it('TC-NFR3-ENC-02 Đường ghi thật: 3 đường × ≥30 khoá; 100% cột encryptedPrivateKey đúng định dạng vault, 0 plaintext', () => {
    rc.detail(`write paths: ${paths.map((p) => `${p.path}=${p.stored.length} keys`).join(', ')}`);
    rc.detail(`keys stored: ${stats.keysStored}; format v1.iv.tag.ct OK: ${stats.formatOk}; independent decrypt → PEM: ${stats.independentRoundTrip}; plaintext leaks: ${stats.plaintextLeaks}; null/empty: ${stats.nullOrEmpty}`);
    expect(paths.map((p) => p.path).sort()).toEqual(['import-p12', 'issue', 'root-ca']);
    expect(paths.find((p) => p.path === 'issue')!.stored.length).toBeGreaterThanOrEqual(PER_PATH);
    expect(paths.find((p) => p.path === 'import-p12')!.stored.length).toBeGreaterThanOrEqual(PER_PATH);
    expect(paths.find((p) => p.path === 'root-ca')!.stored.length).toBeGreaterThanOrEqual(1);
    expect(stats.keysStored).toBeGreaterThanOrEqual(2 * PER_PATH + 1);
    expect(stats.nullOrEmpty).toBe(0);
    expect(stats.formatOk).toBe(stats.keysStored);
    expect(stats.independentRoundTrip).toBe(stats.keysStored);
    expect(stats.plaintextLeaks).toBe(0);
  });

  it('TC-NFR3-ENC-02b Khoá lưu đúng là private key của chứng thư (round-trip qua vault ↔ public key trong cert)', () => {
    let checked = 0;
    for (const p of paths.filter((x) => x.path !== 'root-ca')) {
      for (const row of p.rows.filter((r) => r.encryptedPrivateKey && r.doctorId)) {
        const priv = toForgePrivateKey(vault.decrypt(row.encryptedPrivateKey));
        const pub = forge.pki.certificateFromPem(row.certPem).publicKey as forge.pki.rsa.PublicKey;
        expect(pub.n.compareTo(priv.n)).toBe(0);
        checked++;
      }
    }
    rc.detail(`certificates checked (stored key ↔ certificate public key): ${checked}; required ≥ ${2 * PER_PATH}`);
    expect(checked).toBeGreaterThanOrEqual(2 * PER_PATH);
  });

  it('TC-NFR3-ENC-03 IV: 10,000 lần mã hoá, 0 trùng IV', () => {
    const seen = new Set<string>();
    let dup = 0;
    for (let i = 0; i < IV_SAMPLES; i++) {
      const iv = vault.encrypt('same-plaintext').split('.')[1];
      if (seen.has(iv)) dup++;
      seen.add(iv);
    }
    ivCollisions = dup;
    rc.detail(`encryptions: ${IV_SAMPLES}; unique IVs: ${seen.size}; collisions: ${dup}`);
    expect(seen.size + dup).toBe(IV_SAMPLES);
    expect(dup).toBe(0);
  });

  it('TC-NFR3-ENC-04 Tamper: lật 1 bit ở version/IV/tag/ciphertext → 100% bị phát hiện; khoá sai → lỗi', () => {
    const blob = vault.encrypt('-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(200) + '\n-----END PRIVATE KEY-----');
    const [v, iv, tag, ct] = blob.split('.');
    const flip = (b64: string, byteIdx: number) => {
      const b = Buffer.from(b64, 'base64url');
      b[byteIdx] ^= 0x01;
      return b.toString('base64url');
    };
    const variants: string[] = [];
    variants.push([v === 'v1' ? 'v2' : 'v1', iv, tag, ct].join('.')); // version
    for (let i = 0; i < 12; i++) variants.push([v, flip(iv, i), tag, ct].join('.'));
    for (let i = 0; i < 16; i++) variants.push([v, iv, flip(tag, i), ct].join('.'));
    const ctLen = Buffer.from(ct, 'base64url').length;
    for (let i = 0; i < ctLen; i += Math.max(1, Math.floor(ctLen / 24))) variants.push([v, iv, tag, flip(ct, i)].join('.'));
    variants.push([v, iv, tag, Buffer.from(ct, 'base64url').subarray(0, ctLen - 1).toString('base64url')].join('.')); // cắt cụt
    variants.push([v, iv, tag].join('.')); // thiếu phần
    let detected = 0;
    for (const bad of variants) {
      try {
        vault.decrypt(bad);
      } catch {
        detected++;
      }
    }
    // khoá sai
    const prev = process.env.PKI_MASTER_KEY;
    process.env.PKI_MASTER_KEY = 'c3'.repeat(32);
    let wrongKey = false;
    try {
      new PkiKeyVaultService().decrypt(blob);
    } catch {
      wrongKey = true;
    } finally {
      process.env.PKI_MASTER_KEY = prev;
    }
    tamper = { total: variants.length + 1, detected: detected + (wrongKey ? 1 : 0) };
    rc.detail(`tamper variants: ${variants.length} (version, 12 IV bytes, 16 tag bytes, sampled ciphertext bytes, truncated, missing part) + wrong key; detected ${tamper.detected}/${tamper.total}; wrong key rejected: ${wrongKey}`);
    expect(tamper.detected).toBe(tamper.total);
    expect(vault.decrypt(blob)).toContain('BEGIN PRIVATE KEY'); // đối chứng dương: bản gốc vẫn giải mã được
  });

  describe('TC-NFR3-ENC-05 Cấu hình khoá', () => {
    const withEnv = (env: Record<string, string | undefined>, fn: () => void) => {
      const saved = { PKI_MASTER_KEY: process.env.PKI_MASTER_KEY, NODE_ENV: process.env.NODE_ENV };
      try {
        for (const [k, val] of Object.entries(env)) {
          if (val === undefined) delete process.env[k];
          else process.env[k] = val;
        }
        fn();
      } finally {
        for (const [k, val] of Object.entries(saved)) {
          if (val === undefined) delete process.env[k];
          else process.env[k] = val as string;
        }
      }
    };
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    afterAll(() => warn.mockRestore());

    it('production thiếu PKI_MASTER_KEY → ném lỗi', () => {
      rc.detail('NODE_ENV=production, PKI_MASTER_KEY unset → encrypt() throws PKI_MASTER_KEY error');
      withEnv({ NODE_ENV: 'production', PKI_MASTER_KEY: undefined }, () => expect(() => new PkiKeyVaultService().encrypt('x')).toThrow(/PKI_MASTER_KEY/));
    });
    it('độ dài sai (chuỗi 37 ký tự, 63 hex, 65 hex, 16 byte base64) → ném lỗi', () => {
      rc.detail('invalid keys tested (all must throw "32 byte" error): 37-char string, 63 hex, 65 hex, 16-byte base64, 31-byte base64');
      for (const bad of ['x'.repeat(37), 'a'.repeat(63), 'a'.repeat(65), Buffer.alloc(16, 1).toString('base64'), Buffer.alloc(31, 1).toString('base64')]) {
        withEnv({ NODE_ENV: 'production', PKI_MASTER_KEY: bad }, () => expect(() => new PkiKeyVaultService().encrypt('x')).toThrow(/32 byte/));
      }
    });
    it('hex-64 và base64 của 32 byte được chấp nhận', () => {
      rc.detail('valid keys: 64-hex and base64 of 32 bytes → encrypt/decrypt round-trip OK');
      withEnv({ PKI_MASTER_KEY: 'ab'.repeat(32) }, () => expect(new PkiKeyVaultService().decrypt(new PkiKeyVaultService().encrypt('p'))).toBe('p'));
      withEnv({ PKI_MASTER_KEY: Buffer.alloc(32, 7).toString('base64') }, () => expect(new PkiKeyVaultService().decrypt(new PkiKeyVaultService().encrypt('p'))).toBe('p'));
    });
    it('môi trường development thiếu PKI_MASTER_KEY → vẫn ném lỗi (đã bỏ dev fallback)', () => {
      rc.detail('NODE_ENV=development, PKI_MASTER_KEY unset → encrypt() throws (no dev fallback)');
      withEnv({ NODE_ENV: 'development', PKI_MASTER_KEY: undefined }, () => {
        const v = new PkiKeyVaultService();
        expect(() => v.encrypt('p')).toThrow(/PKI_MASTER_KEY/);
      });
      rc.note('ENC-05: đã loại bỏ dev fallback dẫn xuất từ JWT_SECRET — bắt buộc PKI_MASTER_KEY ở mọi môi trường.');
    });
  });

  describe('TC-NFR3-ENC-06 Không lộ private key', () => {
    it('response của PkiController (cấp, import, list, revoke, CA, CRL, authorities) và log không chứa encryptedPrivateKey / PEM private / blob', async () => {
      const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined));
      const conSpies = (['log', 'info', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
      try {
        const fake = makeFakePkiPrisma(2);
        const auth = new PkiAuthorityService(fake.prisma, vault);
        const certs = new DoctorCertificateService(fake.prisma, auth, vault);
        const ctl = new PkiController(certs, auth);
        const user: any = { userId: 'admin', email: 'a@nfr.test', permissions: [] };

        const issued = await ctl.issue('d1', user);
        const root = await auth.getOrCreateRootCa();
        const { privateKeyPem, publicKeyPem } = await generateRsaKeyPair(2048);
        const { cert } = await auth.issueLeafCertificate({ publicKeyPem, commonName: 'Imp', validDays: 30 });
        const p12 = Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(toForgePrivateKey(privateKeyPem), [cert, root.cert], 'pw', { algorithm: '3des' })).getBytes(), 'binary');
        const imported = await ctl.importP12('d2', { buffer: p12 } as any, { passphrase: 'pw' } as any, user);
        const revoked = await ctl.revoke(fake.certs[0].certificateId, { reason: 'nfr' } as any, user);
        const outputs = [issued, imported, revoked, await ctl.list(), await ctl.list('d1'), await ctl.caCertificate(), await ctl.crl(), await ctl.listAuthorities()];

        const blobs = fake.certs.map((c) => c.encryptedPrivateKey).concat(fake.authorities.map((a) => a.encryptedPrivateKey).filter(Boolean));
        const body = JSON.stringify(outputs);
        const logs = JSON.stringify([...spies, ...conSpies].map((s) => s.mock.calls));
        const leaked: string[] = [];
        for (const [name, text] of [['response', body], ['log', logs]] as const) {
          if (/encryptedPrivateKey/.test(text)) leaked.push(`${name}:field-name`);
          if (/PRIVATE KEY/.test(text)) leaked.push(`${name}:pem`);
          if (blobs.some((b) => text.includes(b))) leaked.push(`${name}:ciphertext`);
          if (text.includes(process.env.PKI_MASTER_KEY as string)) leaked.push(`${name}:master-key`);
        }
        rc.detail(`PkiController outputs inspected: ${outputs.length} (issue, import, revoke, list ×2, CA, CRL, authorities); stored ciphertext blobs checked: ${blobs.length}; response bytes: ${body.length}; captured log calls: ${[...spies, ...conSpies].reduce((n, s) => n + s.mock.calls.length, 0)}; leaks: ${leaked.length}${leaked.length ? ' → ' + leaked.join(', ') : ''}`);
        expect(blobs.length).toBeGreaterThanOrEqual(3);
        expect(leaked).toEqual([]);
        // toPublicCertificate bỏ trường nhạy cảm
        expect(Object.keys(toPublicCertificate(fake.certs[0]))).not.toContain('encryptedPrivateKey');
      } finally {
        [...spies, ...conSpies].forEach((s) => s.mockRestore());
      }
    });
  });

  describe('TC-NFR3-ENC-07 Quét tĩnh', () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []));

    /** Tên field private key lấy TRỰC TIẾP từ schema.prisma (không đoán): các field có tên chứa "private key". */
    const schemaText = fs.readFileSync(path.resolve(SRC_ROOT, '../prisma/schema.prisma'), 'utf8');
    const KEY_FIELDS = [...new Set(schemaText.split(/\r?\n/).filter((l) => /private_?key/i.test(l) && !/^\s*\/\//.test(l)).map((l) => l.trim().split(/\s+/)[0]))];

    /** Ghi vào field cột private key: `<field>: <expr>` mà <expr> không đi qua vault.encrypt và không phải khai báo kiểu. */
    function plaintextPrivateKeyWrites(file: string, text: string): string[] {
      const bad: string[] = [];
      for (const field of KEY_FIELDS) {
        const re = new RegExp(`\\b${field}\\s*:\\s*([^,\\n}]+)`, 'g');
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
          const rhs = m[1].trim();
          const isTypeDecl = /^(string|Buffer|boolean|number|any|unknown|null|undefined)\b/.test(rhs);
          if (isTypeDecl || /\bvault\.encrypt\(/.test(rhs)) continue;
          bad.push(`${path.relative(SRC_ROOT, file)}:${text.slice(0, m.index).split('\n').length} ${field}: ${rhs}`);
        }
      }
      return bad;
    }

    it('mọi chỗ ghi field *PrivateKey* trong src/ đi qua vault.encrypt', () => {
      const files = walk(SRC_ROOT);
      let writes = 0;
      const violations: string[] = [];
      for (const f of files) {
        const text = fs.readFileSync(f, 'utf8');
        writes += (text.match(/\bencryptedPrivateKey\s*:\s*this\.vault\.encrypt\(/g) ?? []).length;
        violations.push(...plaintextPrivateKeyWrites(f, text));
      }
      rc.detail(`files scanned: ${files.length}; private-key fields (from schema.prisma): ${KEY_FIELDS.join(', ')}; writes via vault.encrypt: ${writes} (expected 3: issueForDoctor, importPkcs12, getOrCreateRootCa); plaintext writes: ${violations.length}${violations.length ? ' → ' + violations.join(' ; ') : ''}`);
      expect(writes).toBe(3); // issueForDoctor, importPkcs12, getOrCreateRootCa
      expect(violations).toEqual([]);
    });

    it('mọi cột *private_key* trong schema.prisma có tiền tố encrypted', () => {
      const schema = fs.readFileSync(path.resolve(SRC_ROOT, '../prisma/schema.prisma'), 'utf8');
      const cols = schema.split(/\r?\n/).filter((l) => /private_?key/i.test(l) && !/^\s*\/\//.test(l));
      expect(cols.length).toBeGreaterThanOrEqual(2);
      const bad = cols.filter((l) => {
        const field = l.trim().split(/\s+/)[0];
        const map = /@map\("([^"]+)"\)/.exec(l)?.[1] ?? '';
        return !/^encrypted/.test(field) || !/^encrypted_/.test(map);
      });
      rc.detail(`private_key columns in schema.prisma: ${cols.length} (${cols.map((l) => l.trim().split(/\s+/)[0]).join(', ')}); not prefixed 'encrypted': ${bad.length}${bad.length ? ' → ' + bad.join(' ; ') : ''}`);
      expect(bad).toEqual([]);
    });

    it('bộ quét thật sự bắt được ghi plaintext (đối chứng)', () => {
      rc.detail('scanner flags plaintext sample (1 hit) and ignores vault.encrypt sample (0 hits)');
      expect(KEY_FIELDS).toContain('encryptedPrivateKey');
      expect(plaintextPrivateKeyWrites('x.ts', 'create({ data: { encryptedPrivateKey: privateKeyPem } })')).toHaveLength(1);
      expect(plaintextPrivateKeyWrites('x.ts', 'create({ data: { encryptedPrivateKey: this.vault.encrypt(pem) } })')).toHaveLength(0);
    });
  });

  it('TC-NFR3-ENC-08 Negative control: vault giả lưu plaintext → ENC-02 phải đỏ', async () => {
    const plainVault = { encrypt: (p: string) => p, decrypt: (b: string) => b };
    const bad = await exerciseWritePaths(plainVault, 2);
    const s = evaluate(bad);
    const caught = s.formatOk < s.keysStored && s.plaintextLeaks > 0 && s.independentRoundTrip < s.keysStored;
    rc.detail(`plaintext vault: keys ${s.keysStored}; format OK ${s.formatOk}; plaintext leaks ${s.plaintextLeaks}; independent round-trip ${s.independentRoundTrip}; caught=${caught}`);
    rc.selfCheck('TC-NFR3-ENC-08', caught);
    expect(caught).toBe(true);
    // đối chứng: cùng bộ đánh giá trên vault thật vẫn xanh
    expect(stats.plaintextLeaks).toBe(0);
  });
});
