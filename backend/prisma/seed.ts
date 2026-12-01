
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as fs from 'fs';
import * as path from 'path';

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error('DATABASE_URL is not defined. Please add it to your .env file.');
}

const adapter = new PrismaPg({ connectionString });
const prisma = new PrismaClient({ adapter });

async function main() {
  const seedsDir = path.join(__dirname, 'seeds');

  if (!fs.existsSync(seedsDir)) {
    throw new Error(`Thư mục không tồn tại: ${seedsDir}`);
  }

  // Lấy tên file seed từ command line
  // Ví dụ: npm run seed -- 01-role.seed.ts
  const targetFile = process.argv[2];

  // Lấy danh sách tất cả file seed và sắp xếp theo thứ tự
  let seedFiles = fs
    .readdirSync(seedsDir)
    .filter(
      (file) =>
        (file.endsWith('.seed.ts') || file.endsWith('.seed.js')) &&
        !file.startsWith('.'),
    )
    .sort((a, b) => a.localeCompare(b, 'en'));

  // Nếu có truyền tên file thì chỉ chạy file đó
  if (targetFile) {
    seedFiles = seedFiles.filter((file) => file === targetFile);

    if (seedFiles.length === 0) {
      throw new Error(`Không tìm thấy seed file: ${targetFile}`);
    }
  }

  console.log(
    targetFile
      ? `Bắt đầu chạy seed riêng: ${targetFile}`
      : 'Bắt đầu chạy tất cả các file seed...',
  );

  console.log(`Danh sách ${seedFiles.length} file:`, seedFiles);

  for (const file of seedFiles) {
    const filePath = path.join(seedsDir, file);

    console.log(`Đang thực thi: ${file}`);

    try {
      const seedModule = await import(filePath);

      const seedFunc =
        seedModule.default ||
        seedModule.seed ||
        Object.values(seedModule).find(
          (exp) => typeof exp === 'function',
        );

      if (typeof seedFunc === 'function') {
        await seedFunc(prisma);
        console.log(`Hoàn thành: ${file}`);
      } else {
        console.warn(
          `Bỏ qua ${file}: Không tìm thấy function seed được export!`,
        );
      }
    } catch (error) {
      console.error(`Lỗi khi chạy seed file ${file}:`, error);
      throw error;
    }
  }

  console.log('Đã chạy xong quá trình Seed!');
}

main()
  .catch((e) => {
    console.error('Lỗi quá trình Seed:', e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
