import sharp = require('sharp');

export interface RenderedEcgLeadImage {
    fileName: string;
    attachmentRole: 'key_image' | 'secondary';
    buffer: Buffer;
}

const WIDTH = 1200;
const HEIGHT = 420;
const PAD_LEFT = 54;
const PAD_RIGHT = 24;
const PAD_TOP = 44;
const PAD_BOTTOM = 36;
const PLOT_W = WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_H = HEIGHT - PAD_TOP - PAD_BOTTOM;

/**
 * Downsample giữ nguyên đỉnh nhọn (min/max theo từng cột pixel) để không làm mất đỉnh R khi bản ghi dài.
 */
function buildPolylinePoints(samples: Float32Array, yMin: number, yMax: number): string {
    const n = samples.length;
    if (n === 0) return '';
    const ySpan = yMax - yMin || 1;
    const toY = (v: number) => {
        const clamped = Math.max(yMin, Math.min(yMax, v));
        return PAD_TOP + (1 - (clamped - yMin) / ySpan) * PLOT_H;
    };

    const pts: string[] = [];
    if (n <= PLOT_W) {
        const denom = Math.max(1, n - 1);
        for (let i = 0; i < n; i++) {
            const x = PAD_LEFT + (i / denom) * PLOT_W;
            pts.push(`${x.toFixed(1)},${toY(samples[i]).toFixed(1)}`);
        }
        return pts.join(' ');
    }

    const bins = PLOT_W;
    for (let b = 0; b < bins; b++) {
        const start = Math.floor((b * n) / bins);
        const end = Math.min(n, Math.floor(((b + 1) * n) / bins));
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = start; i < end; i++) {
            const v = samples[i];
            if (v < lo) lo = v;
            if (v > hi) hi = v;
        }
        if (!Number.isFinite(lo)) continue;
        const x = PAD_LEFT + b;
        pts.push(`${x.toFixed(1)},${toY(hi).toFixed(1)}`);
        if (Math.abs(hi - lo) > 1e-6) {
            pts.push(`${x.toFixed(1)},${toY(lo).toFixed(1)}`);
        }
    }
    return pts.join(' ');
}

function computeYRange(series: Float32Array[]): [number, number] {
    let min = Infinity;
    let max = -Infinity;
    for (const arr of series) {
        for (let i = 0; i < arr.length; i++) {
            const v = arr[i];
            if (Number.isFinite(v)) {
                if (v < min) min = v;
                if (v > max) max = v;
            }
        }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) return [-2, 2];
    if (Math.abs(max - min) < 1e-4) return [min - 1, max + 1];
    const pad = (max - min) * 0.12;
    return [min - pad, max + pad];
}

function escapeXml(str: string): string {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildChartSvg(opts: {
    title: string;
    subtitle: string;
    series: { label: string; color: string; samples: Float32Array }[];
}): string {
    const [yMin, yMax] = computeYRange(opts.series.map((s) => s.samples));
    const totalSamples = opts.series[0]?.samples.length ?? 0;

    // Lưới ECG nhỏ (20px) & lớn (100px)
    const minorStep = 20;
    const majorStep = 100;
    const gridLines: string[] = [];
    for (let x = PAD_LEFT; x <= PAD_LEFT + PLOT_W; x += minorStep) {
        const isMajor = (x - PAD_LEFT) % majorStep === 0;
        gridLines.push(
            `<line x1="${x}" y1="${PAD_TOP}" x2="${x}" y2="${PAD_TOP + PLOT_H}" stroke="${isMajor ? '#fca5a5' : '#fee2e2'}" stroke-width="${isMajor ? 1 : 0.6}" />`,
        );
    }
    for (let y = PAD_TOP; y <= PAD_TOP + PLOT_H; y += minorStep) {
        const isMajor = (y - PAD_TOP) % majorStep === 0;
        gridLines.push(
            `<line x1="${PAD_LEFT}" y1="${y}" x2="${PAD_LEFT + PLOT_W}" y2="${y}" stroke="${isMajor ? '#fca5a5' : '#fee2e2'}" stroke-width="${isMajor ? 1 : 0.6}" />`,
        );
    }

    // Nhãn trục Y (max, mid, min)
    const yMid = (yMin + yMax) / 2;
    const yLabels = [
        { y: PAD_TOP + 10, val: yMax },
        { y: PAD_TOP + PLOT_H / 2 + 4, val: yMid },
        { y: PAD_TOP + PLOT_H - 2, val: yMin },
    ]
        .map(
            (t) =>
                `<text x="${PAD_LEFT - 8}" y="${t.y}" text-anchor="end" font-family="Arial, sans-serif" font-size="11" fill="#64748b">${t.val.toFixed(1)}</text>`,
        )
        .join('');

    // Nhãn trục X (5 mốc mẫu)
    const xTicks = [0, 0.25, 0.5, 0.75, 1]
        .map((ratio) => {
            const x = PAD_LEFT + ratio * PLOT_W;
            const idx = Math.round(ratio * Math.max(0, totalSamples - 1));
            return `<text x="${x.toFixed(1)}" y="${HEIGHT - 12}" text-anchor="middle" font-family="Arial, sans-serif" font-size="11" fill="#64748b">#${idx}</text>`;
        })
        .join('');

    // Legend khi vẽ nhiều đạo trình
    const legend =
        opts.series.length > 1
            ? opts.series
                  .map(
                      (s, i) =>
                          `<g transform="translate(${WIDTH - PAD_RIGHT - 160 + i * 80}, 16)">
                            <line x1="0" y1="6" x2="14" y2="6" stroke="${s.color}" stroke-width="2.5" />
                            <text x="19" y="10" font-family="Arial, sans-serif" font-size="12" font-weight="bold" fill="#334155">${escapeXml(s.label)}</text>
                          </g>`,
                  )
                  .join('')
            : '';

    const polylines = opts.series
        .map((s) => {
            const points = buildPolylinePoints(s.samples, yMin, yMax);
            return `<polyline fill="none" stroke="${s.color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" points="${points}" />`;
        })
        .join('\n');

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <rect width="${WIDTH}" height="${HEIGHT}" fill="#ffffff" />
  <text x="${PAD_LEFT}" y="24" font-family="Arial, sans-serif" font-size="15" font-weight="bold" fill="#0f172a">${escapeXml(opts.title)}</text>
  <text x="${PAD_LEFT + 220}" y="24" font-family="Arial, sans-serif" font-size="12" fill="#64748b">${escapeXml(opts.subtitle)}</text>
  ${legend}
  <rect x="${PAD_LEFT}" y="${PAD_TOP}" width="${PLOT_W}" height="${PLOT_H}" fill="#fffafa" stroke="#e2e8f0" stroke-width="1" />
  ${gridLines.join('\n  ')}
  ${polylines}
  ${yLabels}
  ${xTicks}
</svg>`;
}

/**
 * Render 3 ảnh PNG sạch (Lead I, Lead II, Lead I + II) từ dữ liệu sóng ECG thực tế (không vẽ anomaly AI).
 */
export async function buildEcgLeadWaveformImages(input: {
    leadNames: string[];
    leads: Float32Array[];
    sampleRateHz: number;
}): Promise<RenderedEcgLeadImage[]> {
    const idxI = input.leadNames.findIndex((n) => n.trim().toUpperCase() === 'I');
    const idxII = input.leadNames.findIndex((n) => n.trim().toUpperCase() === 'II');
    const leadISamples = input.leads[idxI >= 0 ? idxI : 0];
    const leadIISamples = input.leads[idxII >= 0 ? idxII : Math.min(1, input.leads.length - 1)];

    if (!leadISamples || leadISamples.length === 0) return [];

    const totalSamples = leadISamples.length;
    const durationSec = input.sampleRateHz > 0 ? (totalSamples / input.sampleRateHz).toFixed(1) : '0.0';
    const subtitle = `${input.sampleRateHz} Hz · ${totalSamples} mẫu · ${durationSec}s`;

    const specs: {
        fileName: string;
        attachmentRole: 'key_image' | 'secondary';
        title: string;
        series: { label: string; color: string; samples: Float32Array }[];
    }[] = [
        {
            fileName: 'ecg-lead-I.png',
            attachmentRole: 'secondary',
            title: 'ECG · Đạo trình I (Lead I)',
            series: [{ label: 'Lead I', color: '#b91c1c', samples: leadISamples }],
        },
        {
            fileName: 'ecg-lead-II.png',
            attachmentRole: 'key_image',
            title: 'ECG · Đạo trình II (Lead II)',
            series: [{ label: 'Lead II', color: '#b91c1c', samples: leadIISamples }],
        },
    ];

    if (leadIISamples && leadIISamples !== leadISamples) {
        specs.push({
            fileName: 'ecg-lead-I-II.png',
            attachmentRole: 'secondary',
            title: 'ECG · Đạo trình I + II',
            series: [
                { label: 'Lead I', color: '#dc2626', samples: leadISamples },
                { label: 'Lead II', color: '#2563eb', samples: leadIISamples },
            ],
        });
    }

    const results: RenderedEcgLeadImage[] = [];
    for (const spec of specs) {
        const svg = buildChartSvg({ title: spec.title, subtitle, series: spec.series });
        const buffer = await sharp(Buffer.from(svg)).png().toBuffer();
        results.push({
            fileName: spec.fileName,
            attachmentRole: spec.attachmentRole,
            buffer,
        });
    }
    return results;
}
