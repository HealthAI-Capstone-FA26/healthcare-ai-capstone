/**
 * Gắn nhãn loại cho từng ý khám trước khi lưu: "[Loại 1] ...; [Loại 2] ...; [Khác] ...".
 * Frontend gửi mỗi bước khám là 1 chuỗi ngăn cách bằng ";" — nhận diện loại theo câu mở đầu
 * (khớp cardiacExamConfig.ts của FE-Web và findings-composer.ts). Ý không nhận diện được vào "[Khác]".
 * Gọi lại nhiều lần cho cùng 1 chuỗi không sinh nhãn trùng.
 */
export type FindingTextKey = 'inspectionFindings' | 'palpationFindings' | 'percussionFindings' | 'auscultationFindings';

const OTHER = 'Khác';

const CATEGORIES: Record<FindingTextKey, [label: string, pattern: RegExp][]> = {
    inspectionFindings: [
        ['Môi, niêm mạc, đầu chi', /^(môi|da niêm mạc|da & niêm mạc|da\/niêm mạc|ngón tay dùi trống)/i],
        ['Tĩnh mạch cổ', /^tĩnh mạch cổ/i],
        ['Vùng cổ', /^(động mạch chủ|tuyến giáp)/i],
        ['Thành ngực', /^(thành ngực|lồng ngực)/i],
        ['Sẹo mổ', /^(không có sẹo mổ|có sẹo mổ|sẹo mổ)/i],
        ['Mỏm tim', /^(mỏm tim|nhịp tim yếu|khối u đập)/i],
        ['Bụng', /^(vùng thượng vị|gan to)/i],
    ],
    palpationFindings: [
        ['Rung miêu', /^(không có|có) rung miêu/i],
        ['Mỏm tim', /^mỏm tim/i],
        ['Dấu Harzer', /^dấu (hiệu )?hart?zer/i],
        ['Mạch ngoại vi', /^mạch ngoại vi/i],
    ],
    percussionFindings: [
        ['Phổi hai bên', /^phổi (hai bên|gõ)/i],
        ['Diện đục tim', /^diện đục/i],
    ],
    auscultationFindings: [
        ['Ổ van ĐM chủ', /^ổ van đm chủ:/i],
        ['Ổ van ĐM phổi', /^ổ van đm phổi:/i],
        ['Ổ Erb', /^ổ erb:/i],
        ['Ổ van ba lá', /^ổ van ba lá:/i],
        ['Ổ van hai lá', /^ổ van hai lá:/i],
        ['Nhịp tim', /^(nhịp|tần số tim|tim đều|loạn nhịp|ngoại tâm thu)/i],
        ['Phổi', /^phổi/i],
        ['Tiếng tim', /^(t1|t2|tiếng|không phát hiện tiếng thổi)/i],
    ],
};

export function labelFindings(key: FindingTextKey, text: string): string {
    return text
        .split(/[;\n]+/)
        .map((segment) => segment.trim())
        .filter(Boolean)
        .map((segment) => {
            const existingLabel = segment.match(/^\[([^\]]+)\]\s*:?\s*(.*)$/);
            if (existingLabel) {
                const body = existingLabel[2].trim();
                return body ? `[${existingLabel[1]}]: ${body}` : `[${existingLabel[1]}]:`;
            }
            const label = CATEGORIES[key].find(([, pattern]) => pattern.test(segment))?.[0] ?? OTHER;
            // Bỏ tiền tố "Loại: " đã có sẵn trong câu (5 ổ van, "Khác: ...") để không lặp tên loại.
            const prefix = `${label}:`;
            const body = segment.toLowerCase().startsWith(prefix.toLowerCase())
                ? segment.slice(prefix.length).trim()
                : segment;
            return `[${label}]: ${body}`;
        })
        .join('; ');
}
