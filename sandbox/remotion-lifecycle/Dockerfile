# Development lifecycle image only. Build with an already verified immutable
# official Node digest, then select the resulting immutable local image ID.
ARG NODE_IMAGE
FROM ${NODE_IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
RUN npm config ls --json | node -e 'const c = JSON.parse(require("node:fs").readFileSync(0)); if (c["dangerously-allow-all-scripts"] !== false) process.exit(1)'
WORKDIR /opt/relay
COPY sandbox/remotion/installed_project.py ./installed_project.py
COPY sandbox/remotion-lifecycle/bootstrap.py sandbox/remotion-lifecycle/lifecycle.cjs ./lifecycle/
ENV HOME=/tmp/home XDG_CACHE_HOME=/tmp/cache NVIDIA_VISIBLE_DEVICES=void
USER 10001:10001
ENTRYPOINT ["/usr/bin/python3", "/opt/relay/lifecycle/bootstrap.py"]
