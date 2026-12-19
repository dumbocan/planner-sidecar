# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM ghcr.io/openclaw/openclaw@sha256:65fa6a27c80047b3b6ed8b478cc5a90c6cee9d6cd39e692e4529ec7e82f22277 AS gentle-ai-extract

USER root
ARG TARGETOS
ARG TARGETARCH

COPY artifacts/ /artifacts/

RUN case "${TARGETOS}/${TARGETARCH}" in \
      linux/amd64) \
        archive="gentle-ai_5.3.1_linux_amd64.tar.gz"; \
        checksum="b4d412669a9f25526ee0233970b1a3633c0d22591ab6652612e29fa50a3c7aba"; \
        ;; \
      linux/arm64) \
        archive="gentle-ai_5.3.1_linux_arm64.tar.gz"; \
        checksum="3199f51c58396e1b8ecb2886730d6747abaa9346b56bc7021331bafc6018c2d2"; \
        ;; \
      *) \
        echo "unsupported Gentle-AI platform: ${TARGETOS}/${TARGETARCH}" >&2; \
        exit 1; \
        ;; \
    esac \
    && echo "${checksum}  /artifacts/${archive}" | sha256sum --check \
    && mkdir /out \
    && tar --extract --gzip --file "/artifacts/${archive}" --directory /out gentle-ai

FROM ghcr.io/openclaw/openclaw@sha256:65fa6a27c80047b3b6ed8b478cc5a90c6cee9d6cd39e692e4529ec7e82f22277

USER root
# Local Whisper transcription needs venv creation inside the mounted state dir.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv \
    && rm -rf /var/lib/apt/lists/*
USER node

COPY --from=gentle-ai-extract /out/gentle-ai /usr/local/bin/gentle-ai

