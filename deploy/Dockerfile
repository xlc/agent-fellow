FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d
WORKDIR /opt/agent-fellow
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile \
 && mkdir -p -m 0700 /var/lib/agent-fellow \
 && chown bun:bun /var/lib/agent-fellow
COPY src ./src
COPY checks ./checks
COPY scripts ./scripts
COPY drizzle ./drizzle
USER bun
ENTRYPOINT ["bun", "--no-env-file", "src/main.ts"]
CMD ["--config", "/opt/agent-fellow/config.ts"]
