# syntax=docker/dockerfile:1.7
#
# Voice's Postgres (design 4.4): Postgres 18 with pgvector, and WAL-G for continuous archiving to R2
# with point-in-time restore, kept 30 days (NF-17, 7.7 "Backups"). One image for every environment;
# the bucket, the keys and the restore target come from the service's variables (infra/runbook.md).
#
#   docker build -f infra/postgres/Dockerfile -t voice-postgres .
#
# The build context is the repository root, as Railway builds it (infra/railway/project.ts).

# WAL-G built from source at a pinned commit: pure Go (no cgo), so it runs on any glibc. OpenPGP
# encryption needs no cgo; libsodium would (infra/QUESTIONS.md Q4).
FROM golang:1.27-trixie@sha256:ca6998586c00a2d9337f4ba25f3548ca39a5973b3f15e3d8353ed46fbb330fa2 AS walg
ARG WALG_VERSION=v3.0.11
ARG WALG_COMMIT=7e15f50dcb873471b502669e79e7fde2818ee292
WORKDIR /src
RUN git clone --depth 1 --branch "${WALG_VERSION}" https://github.com/wal-g/wal-g.git . \
 && test "$(git rev-parse HEAD)" = "${WALG_COMMIT}" \
 && CGO_ENABLED=0 go build -buildvcs=false -trimpath \
      -tags "disable_grpc_modules grpcnotrace" \
      -ldflags "-s -w -X github.com/wal-g/wal-g/cmd/pg.walgVersion=${WALG_VERSION} -X github.com/wal-g/wal-g/cmd/pg.gitRevision=${WALG_COMMIT}" \
      -o /out/wal-g ./main/pg \
 && /out/wal-g --version

# pgvector's Postgres 18 image (Debian 13), pinned by digest. pgvector ships in it.
FROM pgvector/pgvector:pg18@sha256:63e9cea029fb69c2afb405eadc3e39e40d0619028d7745d203c04fd3352d3f2d
COPY --from=walg /out/wal-g /usr/local/bin/wal-g
COPY infra/postgres/voice-entrypoint.sh infra/postgres/voice-backup.sh infra/postgres/voice-restore.sh /usr/local/bin/
COPY infra/postgres/initdb/ /docker-entrypoint-initdb.d/
COPY infra/postgres/voice-backups-switch.sql infra/postgres/voice-volume-report.sql /usr/local/share/voice/
RUN chmod 0755 /usr/local/bin/voice-entrypoint.sh /usr/local/bin/voice-backup.sh /usr/local/bin/voice-restore.sh

# Archiving (NF-17: "at most about 1 minute of data lost"): a WAL segment is shipped when it fills
# and at least every 60 s (DELETION_AND_BACKUPS.MAX_DATA_LOSS_MS). infra/test/files.test.ts holds
# these settings to the contracts' numbers.
ENV VOICE_ARCHIVE_TIMEOUT_SECONDS=60 \
    VOICE_BACKUP_INTERVAL_SECONDS=86400 \
    VOICE_BACKUP_RETENTION_DAYS=30 \
    WALG_COMPRESSION_METHOD=lz4 \
    AWS_S3_FORCE_PATH_STYLE=true \
    AWS_REGION=auto

ENTRYPOINT ["voice-entrypoint.sh"]
CMD ["postgres"]
