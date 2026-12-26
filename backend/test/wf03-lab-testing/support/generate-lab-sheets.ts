/**
 * CLI sinh ảnh phiếu xét nghiệm.
 *   npm run gen:lab-sheet -- --name "Nguyễn Văn An" --gender male --year 1968 [--scenario abnormal] [--layout standard|two-column] [--out tmp/lab-sheets]
 * Không truyền --name: sinh bộ mẫu (2 bệnh nhân x 3 kịch bản). Họ tên + năm sinh phải trùng hồ sơ bệnh nhân khi quét trong app.
 */
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Gender, generateLabSheetImage, LabSheetOptions, Scenario, SheetLayout } from './lab-sheet-generator';

const SCENARIOS: Scenario[] = ['normal', 'abnormal', 'critical'];

async function main() {
    const args = process.argv.slice(2);
    const get = (key: string) => (args.includes(`--${key}`) ? args[args.indexOf(`--${key}`) + 1] : undefined);
    const out = get('out') ?? 'tmp/lab-sheets';
    const name = get('name');
    const scenario = get('scenario') as Scenario | undefined;
    const layout = (get('layout') ?? 'standard') as SheetLayout;
    if (!['standard', 'two-column'].includes(layout)) throw new Error('--layout phải là standard | two-column');
    if (scenario && !SCENARIOS.includes(scenario)) throw new Error(`--scenario phải là ${SCENARIOS.join(' | ')}`);

    const people = name
        ? [{ fullName: name, gender: get('gender') as Gender, birthYear: Number(get('year')) }]
        : [
              { fullName: 'Nguyễn Văn An', gender: 'male' as const, birthYear: 1968 },
              { fullName: 'Trần Thị Bích', gender: 'female' as const, birthYear: 1975 },
          ];
    const jobs: LabSheetOptions[] = people.flatMap((p) =>
        (scenario ? [scenario] : name ? ['normal' as const] : SCENARIOS).map((s) => ({ ...p, scenario: s })),
    );

    mkdirSync(out, { recursive: true });
    for (const job of jobs) {
        const { sheet, png } = await generateLabSheetImage({ ...job, layout });
        const slug = job.fullName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const base = join(out, `${slug}-${job.gender}-${job.birthYear}-${job.scenario}${layout === 'two-column' ? '-2cot' : ''}`);
        writeFileSync(`${base}.png`, png);
        writeFileSync(`${base}.json`, JSON.stringify(sheet, null, 2)); // đáp án để đối chiếu kết quả OCR
        console.log(`${base}.png`);
    }
}

main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
});
