FROM relay-upscale-image-base:cbb9b88f23033f05a8160db466a79841983095bad98468ba4dbab9eabb06a330 AS runtime
USER 0:0
COPY model.lock.json wheel.lock.json worker.lock.json debian.lock.json verify-assets.py /opt/provision/qwen/
RUN --mount=type=bind,source=assets,target=/opt/provision/qwen/assets,readonly \
    python /opt/provision/qwen/verify-assets.py /opt/provision/qwen /tmp/wheel-requirements.lock && \
    (dpkg -i /opt/provision/qwen/assets/debs/*.deb >/tmp/qwen-dpkg.log 2>&1 || { tail -n 80 /tmp/qwen-dpkg.log; exit 1; }) && \
    rm /tmp/qwen-dpkg.log && \
    test -z "$(dpkg --audit)" && \
    python -m pip install --disable-pip-version-check --no-index --no-deps --no-cache-dir --require-hashes \
      --find-links=/opt/provision/qwen/assets/wheels -r /tmp/wheel-requirements.lock && \
    rm /tmp/wheel-requirements.lock && \
    python -m pip check && \
    ln -s /usr/local/bin/python3 /usr/bin/python3 && \
    /usr/bin/ffmpeg -version >/dev/null && \
    install -d /opt/models && \
    cp -r /opt/provision/qwen/assets/asr /opt/provision/qwen/assets/aligner /opt/models/ && \
    cp /opt/provision/qwen/assets/license/Apache-2.0.txt /opt/models/ && \
    cp /opt/provision/qwen/assets/code/*.py /opt/relay/ && \
    chmod a=r /opt/relay/legacy_asr.py /opt/relay/asr-qwen-runner.py /opt/provision/qwen/*.json /opt/provision/qwen/verify-assets.py && \
    chmod -R a=rX /opt/models
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 PYTHONDONTWRITEBYTECODE=1 NUMBA_CACHE_DIR=/tmp/numba
ENTRYPOINT ["/usr/bin/python3", "/opt/relay/legacy_asr.py"]

FROM runtime AS qwen-asr
RUN printf '%s\n' '{"provider":"qwen-asr"}' > /opt/relay/model.json && chmod a=r /opt/relay/model.json
USER 10001:10001

FROM runtime AS qwen-aligner
RUN printf '%s\n' '{"provider":"qwen-aligner"}' > /opt/relay/model.json && chmod a=r /opt/relay/model.json
USER 10001:10001
