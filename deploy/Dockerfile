FROM ghcr.io/sigstore/cosign/cosign:v3.1.7@sha256:14c59b6bf8c81a92558aef3628978860e0ca4997797cff8d1bb363d61266134d AS cosign
FROM gcr.io/go-containerregistry/crane:v0.21.6@sha256:0ae17ecb34315aa7cbff28f6eddee3b7adae0b2f90101260d990804db1eb0084 AS crane
FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS base
WORKDIR /opt/agent-fellow
COPY package.json bun.lock ./

FROM base AS descriptors
RUN bun install --frozen-lockfile
COPY .papi/polkadot-api.json ./.papi/
COPY .papi/metadata ./.papi/metadata
RUN --network=none bun run generate:storage

FROM base
COPY --from=cosign /ko-app/cosign /usr/local/bin/cosign
COPY --from=crane /ko-app/crane /usr/local/bin/crane
RUN bun install --production --frozen-lockfile \
 && mkdir -p -m 0700 /var/lib/agent-fellow \
 && chown bun:bun /var/lib/agent-fellow
COPY --from=descriptors /opt/agent-fellow/.papi/descriptors ./.papi/descriptors
COPY src ./src
COPY checks ./checks
COPY scripts ./scripts
COPY drizzle ./drizzle
COPY config.compose.example.ts ./config.default.ts
ARG BUILD_REVISION
RUN printf '%s\n' "$BUILD_REVISION" > BUILD_REVISION
USER bun
ENTRYPOINT ["bun", "--no-env-file", "scripts/operator-container.ts"]
CMD ["start"]
