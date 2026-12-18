FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip \
    grep -iE "^paddle" requirements.txt > /tmp/paddle.txt \
    && pip install --retries 10 --timeout 120 -r /tmp/paddle.txt
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --retries 10 --timeout 120 -r requirements.txt

COPY app.py step1_preprocess.py step2_redact.py step2_redact_image.py ./

# Tải model vào image ngay lúc build
ENV PADDLE_PDX_MODEL_SOURCE=huggingface
RUN python -c "import app"

# Model đã có sẵn, không cần kiểm tra mạng khi chạy
ENV PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True

EXPOSE 8100

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8100"]