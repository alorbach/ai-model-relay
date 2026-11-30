# Development image only. The public backend remains disabled until the
# registry-restricted installation stage exists and real GPU tests pass.
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium python3 ca-certificates libgl1 libegl1 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/relay
COPY package.json package-lock.json ./
# These are operator-owned dependencies, not an uploaded project.
RUN npm ci --ignore-scripts --no-audit --no-fund --cache /opt/relay/npm-cache && \
    sha256sum package-lock.json | cut -d' ' -f1 > /opt/relay/cache-lock-sha256 && \
    useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin renderer && \
    chmod -R a-w /opt/relay
COPY bootstrap.py project_zip.py installed_project.py render.cjs gpu.cjs ./
ENV HOME=/tmp/home XDG_CACHE_HOME=/tmp/cache NVIDIA_DRIVER_CAPABILITIES=graphics,utility,compute
USER 10001:10001
ENTRYPOINT ["/usr/bin/python3", "/opt/relay/bootstrap.py"]
