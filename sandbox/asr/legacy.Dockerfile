# Build from repository root, with a reviewed offline CUDA runtime and baked
# /opt/models/asr + /opt/models/aligner (Qwen) or /opt/models/whisper (Whisper).
# ASR_BASE_IMAGE must contain /opt/relay/model.json {"provider":"..."}, ffmpeg,
# /usr/bin/python3 and the matching locked runtime dependencies and model files.
ARG ASR_BASE_IMAGE
FROM ${ASR_BASE_IMAGE}
USER 0
COPY sandbox/asr/asr.py sandbox/asr/legacy_asr.py src/asr-qwen-runner.py /opt/relay/
RUN chmod -R a=rX /opt/relay /opt/models
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
USER 10001:10001
ENTRYPOINT ["/usr/bin/python3", "/opt/relay/legacy_asr.py"]
