FROM gotenberg/gotenberg:8.40.0
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
    poppler-utils python3 fonts-noto-core && rm -rf /var/lib/apt/lists/*
COPY converter.py checks.py /opt/
USER gotenberg
CMD ["python3", "-u", "/opt/converter.py"]
