# osmium-tool for scripts/build-places.ts, used only when osmium is not installed locally.
# Built by the script as places-osmium:local; nothing is installed on the host.
FROM debian:trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends osmium-tool \
  && rm -rf /var/lib/apt/lists/*
