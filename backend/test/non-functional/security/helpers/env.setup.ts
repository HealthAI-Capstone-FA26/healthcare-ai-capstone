// Biến môi trường GIẢ, cố định (deterministic). KHÔNG đọc .env thật.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'nfr3-test-jwt-secret-not-a-real-secret';
process.env.PKI_MASTER_KEY = '5a'.repeat(32); // 64 hex = 32 byte
process.env.PKI_ROOT_CA_BITS = '2048';
process.env.SEED_SKIP_STORAGE = 'true';
process.env.S3_PUBLIC_URL = 'https://storage.invalid/capstone';
process.env.DATABASE_URL = 'postgresql://nfr:nfr@127.0.0.1:1/nfr';
