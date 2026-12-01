# Build offline from a verified local Qwen image tag and record layer ancestry.
ARG ASR_QWEN_PARENT_TAG
FROM ${ASR_QWEN_PARENT_TAG}
USER 0
COPY instrument-workers.py /opt/provision/instrument-qwen-diagnostics.py
RUN /usr/bin/python3 -B /opt/provision/instrument-qwen-diagnostics.py /opt/relay
USER 10001:10001
