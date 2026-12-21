FROM node:22-bookworm-slim

ARG BUILD_VERSION
LABEL io.hass.version="${BUILD_VERSION}" \
      io.hass.type="app" \
      io.hass.arch="aarch64|amd64"

WORKDIR /app
COPY package.json ./
COPY bridge/package.json bridge/package-lock.json ./bridge/
RUN cd bridge && npm ci --omit=dev
COPY bridge/ ./bridge/
COPY src/ ./src/
CMD ["node", "--experimental-strip-types", "bridge/addon.mjs"]
