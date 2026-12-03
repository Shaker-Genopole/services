# Virtual ESP32 sensors, edge gateway and MCP server (one image, three commands).
FROM python:3.13-slim
WORKDIR /edge
COPY pyproject.toml devices.yaml ./
COPY zk_sla_edge ./zk_sla_edge
RUN pip install --no-cache-dir . && useradd --uid 1000 edge
USER edge
CMD ["zk-sla-simulator", "--devices", "devices.yaml", "--data", "/data", "--host", "0.0.0.0"]
