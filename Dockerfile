# Build stage: install deps and build the Nitro app.
# Same base as the runtime (bookworm-slim) so only one base image is pulled;
# the runtime must be Debian (glibc) for the prebuilt nemo-speech binary.
FROM node:22-bookworm-slim AS build
RUN npm install -g pnpm@10
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

# Runtime stage: Debian (glibc) Node + ffmpeg + yt-dlp + nemo-speech.
# NOTE: node:22-alpine (musl) cannot run the nemo-speech binary, which is
# dynamically linked against glibc (gcompat is missing libanl, __res_init,
# pthread_attr_setaffinity_np, getaddrinfo_a, etc.). bookworm-slim provides
# real glibc for both linux-x86_64-cpu and linux-aarch64-cpu binaries.
FROM node:22-bookworm-slim
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL --retry 3 https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod +x /usr/local/bin/yt-dlp \
    && case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
         arm64) NEMO_ARCH=aarch64 ;; \
         amd64) NEMO_ARCH=x86_64 ;; \
         *) echo "Unsupported architecture: ${TARGETARCH:-$(dpkg --print-architecture)}" >&2; exit 1 ;; \
       esac \
    && curl -fsSL --retry 3 "https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v0.3.0/nemo-speech-0.3.0-linux-${NEMO_ARCH}-cpu.tar.gz" -o /tmp/nemo-speech.tar.gz \
    && mkdir -p /opt/nemo-speech \
    && tar -xzf /tmp/nemo-speech.tar.gz -C /opt/nemo-speech --strip-components=1 \
    && ln -sf /opt/nemo-speech/bin/nemo-speech /usr/local/bin/nemo-speech \
    && rm /tmp/nemo-speech.tar.gz \
    && nemo-speech --version
WORKDIR /app
COPY --from=build /app/.output ./.output
ENV DIALOGGER_HOST=0.0.0.0
ENV DIALOGGER_PORT=4310
ENV DIALOGGER_DATA_DIR=/data
ENV NITRO_HOST=0.0.0.0
ENV NITRO_PORT=4310
EXPOSE 4310
CMD ["node", ".output/server/index.mjs"]
