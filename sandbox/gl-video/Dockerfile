FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS worker-deps

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates ffmpeg fonts-dejavu-core libegl1 libegl-mesa0 \
        libgl1 libgl1-mesa-dri libglvnd0 libsndfile1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 renderer \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin renderer \
    && mkdir -p /output /opt/gl-video \
    && ln -s /tmp/gl-video-job /job

COPY requirements.lock /opt/gl-video/requirements.lock
RUN python -m pip install --no-cache-dir --only-binary=:all: \
    -r /opt/gl-video/requirements.lock \
    && python -m pip check \
    && ffmpeg -hide_banner -encoders > /tmp/encoders \
    && grep -w h264_nvenc /tmp/encoders \
    && grep -w hevc_nvenc /tmp/encoders \
    && grep -w libx264 /tmp/encoders \
    && grep -w aac /tmp/encoders \
    && ffmpeg -hide_banner -filters > /tmp/filters \
    && grep -w drawtext /tmp/filters \
    && grep -w loudnorm /tmp/filters \
    && rm /tmp/encoders /tmp/filters

FROM worker-deps
RUN groupadd --gid 10002 verifier \
    && useradd --uid 10002 --gid 10002 --no-create-home --shell /usr/sbin/nologin verifier
COPY bootstrap.py /opt/gl-video/bootstrap.py

ENV NVIDIA_DRIVER_CAPABILITIES=graphics,video,compute,utility
ENTRYPOINT ["/usr/local/bin/python", "-I", "-u", "/opt/gl-video/bootstrap.py"]
