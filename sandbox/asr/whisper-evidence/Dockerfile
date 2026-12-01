# ASR_WHISPER_PARENT_TAG is a local tag for the reviewed Whisper image.
# Build offline and verify the tag's immutable ID and inherited layers.
ARG ASR_WHISPER_PARENT_TAG
FROM ${ASR_WHISPER_PARENT_TAG}
USER 0
COPY instrument-workers.py /opt/provision/instrument-whisper-evidence.py
RUN /usr/bin/python3 -B /opt/provision/instrument-whisper-evidence.py /opt/relay
USER 10001:10001
