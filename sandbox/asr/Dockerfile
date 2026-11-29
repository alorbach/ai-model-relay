# Operator-supplied, immutable CUDA runtime image with /usr/bin/python3,
# numpy, ctranslate2, faster-whisper and their CUDA/cuDNN libraries installed.
# No automatic image, package or model download is performed by this recipe.
ARG ASR_BASE_IMAGE
FROM ${ASR_BASE_IMAGE}
USER 0
COPY asr.py /opt/relay/asr.py
# Place an independently verified, complete CTranslate2 Whisper snapshot here.
COPY model/ /opt/models/whisper/
RUN chmod -R a=rX /opt/models/whisper /opt/relay
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
USER 10001:10001
ENTRYPOINT ["/usr/bin/python3", "/opt/relay/asr.py"]
