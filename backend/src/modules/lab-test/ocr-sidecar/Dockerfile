FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    OMP_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    MALLOC_ARENA_MAX=2

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --no-cache-dir --retries 10 --timeout 120 -r requirements.txt

COPY app.py step1_preprocess.py step2_redact.py step2_redact_image.py ./

# Khởi tạo cả detection và recognition model lúc build, tránh tải model trong request đầu tiên.
RUN python -c "import app, numpy as np; image = np.zeros((64, 256, 3), dtype=np.uint8); app.ocr(image, use_det=True, use_cls=False, use_rec=False); app.ocr(image, use_det=False, use_cls=False, use_rec=True)"

EXPOSE 8100

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8100", "--workers", "1"]
