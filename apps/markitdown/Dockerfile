# Document converter for the hearth server: markitdown behind a small
# HTTP API (server.py). Compose runs it without network, read-only, as uid
# 1000; see docker-compose.yml (service markitdown).
#
#   docker build -t hearth-markitdown apps/markitdown
#   docker run --rm --network none hearth-markitdown python -I /app/selftest.py

# fsguard comes from git, pinned to the commit of its release
# (requirements.txt); pip checks out exactly that commit. git stays in this
# stage, the image gets only the wheel.
FROM docker.io/library/python:3.13-slim-trixie AS fsguard

ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /build/requirements.txt
RUN grep '^fsguard ' /build/requirements.txt > /build/fsguard.txt \
    && pip wheel --no-deps --wheel-dir /wheels -r /build/fsguard.txt

FROM docker.io/library/python:3.13-slim-trixie

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# OCR for scanned PDFs (convert.py): poppler renders the pages, tesseract
# reads them in German and English.
RUN apt-get update \
    && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-deu \
    && rm -rf /var/lib/apt/lists/*

# markitdown from PyPI, fsguard as the wheel built above; the versions stand
# in requirements.txt.
COPY requirements.txt /build/requirements.txt
COPY --from=fsguard /wheels /build/wheels
RUN grep -v '^fsguard ' /build/requirements.txt > /build/pypi.txt \
    && pip install -r /build/pypi.txt /build/wheels/fsguard-*.whl \
    && rm -rf /build

COPY server.py convert.py selftest.py /app/

USER 1000:1000
EXPOSE 8080
CMD ["python", "-I", "/app/server.py"]
