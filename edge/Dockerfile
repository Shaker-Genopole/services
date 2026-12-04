# Virtual ESP32 sensors, edge gateway, MCP server and LLM agents (one image).
# Build: docker build --build-context fixtures=packages/datasets/fixtures edge
FROM python:3.13-slim
WORKDIR /edge
COPY pyproject.toml devices.yaml ./
COPY zk_sla_edge ./zk_sla_edge
# real dataset rows used when /data is not mounted (compose passes the context)
COPY --from=fixtures . /fixtures
ENV EDGE_FIXTURES_DIR=/fixtures
RUN pip install --no-cache-dir '.[agents]' && useradd --uid 1000 edge
USER edge
CMD ["zk-sla-simulator", "--devices", "devices.yaml", "--data", "/data", "--host", "0.0.0.0"]
