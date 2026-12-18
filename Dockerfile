# syntax=docker/dockerfile:1

# ─────────────────────────────────────────────────────────────────────────────
# Runtime image
#
# Uses the Debian (glibc) image because several native npm packages (sharp,
# @libsql/client) ship glibc-linked binaries that require libc.so, which is
# absent on Alpine/musl.
#
# The landing page client JS and Tailwind CSS are pre-built into public/ during
# image build so the runtime container serves known-good assets instead of
# relying on startup-time bundling.
# ─────────────────────────────────────────────────────────────────────────────
# Pin to Deno 2.9.9 (V8 15.8.62.23) for the V8 JSON.parse() UAF fix (CVE-2026-143945)
# and eMudhra intermediate CA distrust; keep the Debian (glibc) variant.
FROM denoland/deno:debian-2.9.9

WORKDIR /app

# Install ffmpeg for video optimization / transcoding
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

# Copy Deno server source + static assets.
COPY deno.json deno.lock ./
COPY tailwind.config.js ./
COPY main.ts ./
COPY public/ ./public/
COPY src/ ./src/

# Warm the Deno module cache and pre-build the landing assets.
#
# Step 1: deno cache downloads all JSR/npm module sources declared in deno.json.
#
# Note: @libsql/client's native binary is NOT pre-fetched here — attempting to
# load FFI bindings under QEMU emulation (ARM64 builds on amd64 runners) causes
# illegal instruction crashes. The .so binary will be fetched automatically on
# first use at container runtime, which runs natively on the target architecture.
RUN deno cache main.ts && deno task build

# Data volume — SQLite DB and blob storage. Mounted at runtime.
VOLUME ["/app/data"]

EXPOSE 3000

ENTRYPOINT ["deno", "task", "start"]
