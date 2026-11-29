# Operator supplies an immutable, independently reviewed offline image containing
# Python3, PyAV/FFmpeg/libx264, CUDA Torch, BasicSR and Real-ESRGAN. No defaults,
# package installation, model downloads or repository clones are provided.
ARG UPSCALE_BASE_IMAGE
FROM ${UPSCALE_BASE_IMAGE}
ARG UPSCALE_BASE_IMAGE
RUN /usr/bin/python3 -c "import re,sys; assert re.fullmatch(r'[^\s]+@sha256:[0-9a-f]{64}', sys.argv[1])" "$UPSCALE_BASE_IMAGE"
COPY upscale.py /opt/relay/upscale.py
# Deliberately absent from the repository. Supply the exact existing image
# upscaler's x2plus/x4plus checkpoint files; the worker checks their SHA-256.
COPY models/RealESRGAN_x2plus.pth models/RealESRGAN_x4plus.pth /opt/relay/models/
ENV HOME=/tmp HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 OMP_NUM_THREADS=2
USER 10001:10001
ENTRYPOINT ["/usr/bin/python3", "/opt/relay/upscale.py"]
