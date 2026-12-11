FROM --platform=$BUILDPLATFORM node:22-alpine AS web-builder
WORKDIR /app

COPY package.json package-lock.json* ./
COPY shared/package.json shared/
COPY web/package.json web/
COPY extension/package.json extension/

RUN npm install -w @agy-mobile/shared -w @agy-mobile/web --include-workspace-root

COPY shared shared
COPY web web

RUN npm -w @agy-mobile/shared run build && \
    npm -w @agy-mobile/web run build

FROM --platform=$BUILDPLATFORM golang:1.23-alpine AS go-builder
ARG TARGETOS=linux
ARG TARGETARCH
WORKDIR /src

COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -ldflags="-s -w" -o /out/agy-server .

FROM alpine:3.21 AS runtime
WORKDIR /app

RUN apk add --no-cache ca-certificates tzdata && \
    adduser -D -H -u 10001 -s /sbin/nologin agy && \
    mkdir -p /data && \
    chown 10001:10001 /data

ENV PORT=8787 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    WEB_DIST_DIR=/app/web/dist

COPY --from=go-builder /out/agy-server /app/agy-server
COPY --from=web-builder /app/web/dist /app/web/dist

EXPOSE 8787
VOLUME ["/data"]

USER 10001:10001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O - http://127.0.0.1:${PORT}/health || exit 1

CMD ["/app/agy-server"]
