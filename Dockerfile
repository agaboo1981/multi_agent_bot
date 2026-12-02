# Multi-stage Dockerfile for Personal Multi-Agent AI Operating System
FROM rust:1.83-slim AS rust-builder
WORKDIR /build/rust_core
COPY rust_core/ .
RUN cargo build --release

FROM python:3.11-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PMAS_DATA_DIR=/app/data_workspace

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    nodejs \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --upgrade pip && pip install -r requirements.txt

COPY multi_agent_system/ ./multi_agent_system/
COPY node_worker/ ./node_worker/
COPY rust_core/Cargo.toml ./rust_core/Cargo.toml
COPY --from=rust-builder /build/rust_core/target/release/cortex_guard ./rust_core/target/release/cortex_guard
COPY config.sample.yaml boot_colab.py ./

RUN useradd --create-home --shell /bin/bash appuser \
    && mkdir -p /app/data_workspace \
    && chown -R appuser:appuser /app

USER appuser

VOLUME ["/app/data_workspace"]

HEALTHCHECK --interval=60s --timeout=15s --start-period=10s --retries=3 \
    CMD python -c "import multi_agent_system; print('ok')" || exit 1

CMD ["python", "-m", "multi_agent_system.main"]
