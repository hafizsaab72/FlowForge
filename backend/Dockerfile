FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PORT=8000

WORKDIR /app

RUN groupadd --system app && useradd --system --gid app --home-dir /app app

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY app ./app
# SQLite lives in /app/data by default; mount a persistent disk here in production.
RUN mkdir -p /app/data && chown -R app:app /app/data

# No USER here: the entrypoint starts as root only to fix ownership of a mounted disk (Render and
# Docker volumes mount root-owned), then drops to the unprivileged "app" user with setpriv.
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\", \"8000\")}/health', timeout=4)"

CMD ["sh", "-c", "if [ \"$(id -u)\" = 0 ]; then chown -R app:app /app/data 2>/dev/null || true; exec setpriv --reuid=app --regid=app --init-groups uvicorn app.main:app --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*'; else exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*'; fi"]
