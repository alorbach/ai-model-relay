FROM python:3.11.14-slim-bookworm@sha256:83f339c1be6340ae1096010fdccf6552ac932d8f410d45d206014916bdf37e48 AS download
COPY asr-provision-fetch.py /opt/provision/asr-provision-fetch.py
COPY asr-provision-input.lock /opt/provision/asr-provision-input.lock
RUN python /opt/provision/asr-provision-fetch.py

FROM python:3.11.14-slim-bookworm@sha256:83f339c1be6340ae1096010fdccf6552ac932d8f410d45d206014916bdf37e48
COPY --from=download /opt/provision /opt/provision
RUN python -m pip install --disable-pip-version-check --no-index --find-links=/opt/provision/wheels --require-hashes -r /opt/provision/asr-provision-requirements.lock && rm -rf /opt/provision/wheels && ln -s /usr/local/bin/python3 /usr/bin/python3
COPY --from=download /opt/models/whisper /opt/models/whisper
COPY asr-provision-worker.py /opt/relay/asr.py
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 NVIDIA_VISIBLE_DEVICES=all NVIDIA_DRIVER_CAPABILITIES=compute,utility LD_LIBRARY_PATH=/usr/local/lib/python3.11/site-packages/nvidia/cublas/lib:/usr/local/lib/python3.11/site-packages/nvidia/cudnn/lib PYTHONDONTWRITEBYTECODE=1
RUN chmod -R a=rX /opt/models /opt/relay /opt/provision
USER 10001:10001
ENTRYPOINT ["/usr/bin/python3", "/opt/relay/asr.py"]
