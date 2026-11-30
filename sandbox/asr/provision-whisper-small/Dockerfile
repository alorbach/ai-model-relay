# Local immutable image containing the previously locked Linux CUDA/Whisper stack.
# build.js verifies the local tag's immutable ID before build and the complete
# inherited layer prefix afterward (BuildKit cannot FROM a local config ID).
FROM relay-asr-provision:tiny-locked-20261129
USER 0
COPY model.lock.json debian.lock.json worker.lock.json runtime-requirements.lock verify-assets.py /opt/provision/legacy-small/
RUN --mount=type=bind,source=assets,target=/opt/provision/legacy-small/assets,readonly \
    /usr/bin/python3 /opt/provision/legacy-small/verify-assets.py /opt/provision/legacy-small && \
    dpkg -i /opt/provision/legacy-small/assets/debs/*.deb >/tmp/legacy-small-dpkg.log 2>&1 && \
    rm /tmp/legacy-small-dpkg.log && \
    rm -rf /opt/models/whisper
COPY --chmod=0444 assets/model/* /opt/models/whisper/
COPY assets/code/ /opt/relay/
RUN printf '%s\n' '{"provider":"faster-whisper"}' >/opt/relay/model.json && \
    chmod 0555 /opt/models/whisper && \
    chmod -R a=rX /opt/relay /opt/provision/legacy-small && \
    /usr/bin/ffmpeg -version >/dev/null
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 PYTHONDONTWRITEBYTECODE=1
USER 10001:10001
ENTRYPOINT ["/usr/bin/python3", "/opt/relay/legacy_asr.py"]
