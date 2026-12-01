ARG ASR_QWEN_PARENT_TAG
FROM ${ASR_QWEN_PARENT_TAG}
USER 0
COPY qwen_inference_evidence.py /opt/relay/qwen_inference_evidence.py
RUN chmod 0444 /opt/relay/qwen_inference_evidence.py \
    && /usr/bin/python3 -B /opt/relay/qwen_inference_evidence.py /opt/relay
USER 10001:10001
