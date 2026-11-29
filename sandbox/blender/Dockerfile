FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 ffmpeg xz-utils libxrender1 libxi6 libxfixes3 libxkbcommon0 libsm6 libgl1 libegl1 libdbus-1-3 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY blender-4.5.9-linux-x64.tar.xz /tmp/blender.tar.xz
RUN echo 'dcdc3eca6c9825bb35a8033b689c053f3cb5a9b0cd2a61b2eac2a49436b4ad3d  /tmp/blender.tar.xz' | sha256sum -c - && mkdir -p /opt/blender /opt/relay && tar -xJf /tmp/blender.tar.xz --strip-components=1 -C /opt/blender && rm /tmp/blender.tar.xz && useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin renderer
COPY bootstrap.py /opt/relay/bootstrap.py
COPY stream-bootstrap.py /opt/relay/stream-bootstrap.py
COPY project_archive.py /opt/relay/project_archive.py
COPY verify-video.py /opt/relay/verify-video.py
COPY video-checks.py /opt/relay/video_checks.py
ENV HOME=/tmp/home XDG_CACHE_HOME=/tmp/cache BLENDER_USER_CONFIG=/tmp/blender-config BLENDER_USER_SCRIPTS=/tmp/blender-scripts BLENDER_USER_DATAFILES=/tmp/blender-data NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics
USER 10001:10001
ENTRYPOINT ["/opt/blender/blender"]
