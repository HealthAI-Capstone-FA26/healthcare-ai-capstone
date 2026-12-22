/** Dựng chuỗi VietQR (chuẩn EMVCo/NAPAS) cho QR chuyển khoản tĩnh khi PayOS lỗi. */
const tlv = (id: string, value: string) => `${id}${String(value.length).padStart(2, '0')}${value}`;

// CRC16-CCITT (poly 0x1021, init 0xFFFF) theo chuẩn EMVCo.
export function crc16Ccitt(input: string): string {
  let crc = 0xffff;
  for (const byte of Buffer.from(input, 'utf8')) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function buildVietQrString(input: {
  bankBin: string;
  accountNumber: string;
  amount: number;
  content: string;
}): string {
  const beneficiary = tlv('00', input.bankBin) + tlv('01', input.accountNumber);
  const merchant = tlv('00', 'A000000727') + tlv('01', beneficiary) + tlv('02', 'QRIBFTTA');
  const body =
    tlv('00', '01') +
    tlv('01', '12') + // 12 = QR động (có sẵn số tiền)
    tlv('38', merchant) +
    tlv('53', '704') +
    tlv('54', String(Math.round(input.amount))) +
    tlv('58', 'VN') +
    tlv('62', tlv('08', input.content)) +
    '6304';
  return body + crc16Ccitt(body);
}
