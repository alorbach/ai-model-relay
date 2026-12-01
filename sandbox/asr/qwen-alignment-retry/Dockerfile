# Build from the reviewed local Qwen diagnostics child. The base worker is checked before patching.
ARG ASR_QWEN_PARENT_TAG
FROM ${ASR_QWEN_PARENT_TAG}
USER 0
COPY qwen_alignment_retry.py /opt/relay/qwen_alignment_retry.py
RUN chmod 0444 /opt/relay/qwen_alignment_retry.py \
    && /usr/bin/python3 -B /opt/relay/qwen_alignment_retry.py /opt/relay/asr-qwen-runner.py
USER 10001:10001
