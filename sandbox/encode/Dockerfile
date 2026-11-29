FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 ffmpeg && rm -rf /var/lib/apt/lists/* && useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin encoder
COPY encode.py /opt/relay/encode.py
COPY verify.py /opt/relay/verify.py
USER 10001:10001
ENTRYPOINT ["/usr/bin/python3", "/opt/relay/encode.py"]
