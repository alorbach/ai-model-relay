ARG BASE_IMAGE=relay-blender-progress:20261201-cf06ce7
FROM ${BASE_IMAGE} AS render-base

FROM render-base AS optix-files
USER 0:0
COPY NVIDIA-Linux-x86_64-615.78.08-no-compat32.run /tmp/nvidia-driver.run
RUN set -eu; \
    echo 'e9d5167f4ca67f58b2b3447584b1e4273218d5088aba210d3aef2a407e522892  /tmp/nvidia-driver.run' | sha256sum -c -; \
    sh /tmp/nvidia-driver.run --extract-only --target /tmp/nvidia-driver; \
    cd /tmp/nvidia-driver; \
    install -d /optix/lib /optix/data; \
    install -m 0644 libnvoptix.so.615.78.08 libnvidia-rtcore.so.615.78.08 libnvidia-gpucomp.so.615.78.08 /optix/lib/; \
    install -m 0644 nvoptix.bin /optix/data/; \
    ln -s libnvoptix.so.615.78.08 /optix/lib/libnvoptix.so.1; \
    ln -s /usr/share/nvidia/nvoptix.bin /optix/lib/nvoptix.bin

FROM render-base
COPY --from=optix-files /optix/lib/ /opt/relay-optix/
COPY --from=optix-files /optix/data/nvoptix.bin /usr/share/nvidia/nvoptix.bin
COPY stream-bootstrap.py /opt/relay/stream-bootstrap.py
ENV LD_LIBRARY_PATH=/opt/relay-optix
LABEL org.opencontainers.image.base.name="relay-blender-progress:20261201-cf06ce7" \
      org.opencontainers.image.base.digest="sha256:bdddf050261f43d28e3ce561917e29c761b2ba50c7bea64333986d4946620f00" \
      org.opencontainers.image.vendor="Local OptiX on WSL experiment" \
      org.opencontainers.image.version="615.78.08"
