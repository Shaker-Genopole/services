# services

These are the dockerised microservices of the Shaker Genopole ZK-SLA platform. Edge gateways stream pseudonymised IoT telemetry. A pool of prover workers turns each SLA period into a Groth16 (BLS12-381) proof, which settles on Sui without revealing devices, locations or raw readings.

| Repository                                                          | Role                                                                            |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [contracts](https://github.com/Shaker-Genopole/contracts)           | Sui Move package: verifier registry, SLA escrow, ZK negotiation                 |
| [zk-circuits](https://github.com/Shaker-Genopole/zk-circuits)       | Circuits, trusted-setup artifacts, prover and Sui encoders (`@zk-sla/circuits`) |
| **services**                                                        | Microservices (this repository)                                                 |
| [infrastructure](https://github.com/Shaker-Genopole/infrastructure) | Full-stack compose from published images, Kubernetes manifests, Terraform       |
| [fontend](https://github.com/Shaker-Genopole/fontend)               | Web console                                                                     |

## Architecture

<p align="center">
  <a href="docs/architecture.pdf"><img src="docs/architecture.png" alt="ZK-SLA platform: hospital edge with sensors, edge gateway and edge AI; cloud microservices with web console, API gateway, telemetry ingest, scheduler, RabbitMQ, prover workers and MongoDB; Sui blockchain with the SLA agreement, Groth16 verifier, negotiation and escrow" width="100%"></a>
</p>

_Figure 1. Platform architecture ([PDF](docs/architecture.pdf), source [docs/architecture.drawio](docs/architecture.drawio)). The numbered steps trace one SLA period from sensor to settlement. Icons: Microsoft Azure architecture icons and draw.io basic shapes._

1. Sensors stream vital signs to the edge gateway.
2. The edge AI classifies ECG beats locally and flags anomalies.
3. Pseudonymised batches reach the telemetry ingest, which measures sensor-to-cloud latency.
4. The scheduler queues every SLA period that has ended.
5. A prover worker checks the period and produces a Groth16 proof (BLS12-381).
6. The proof is submitted to Sui and verified natively by `sui::groth16`.
7. The agreement releases the reward, or the consumer claims the penalty after the grace window.

### Proof pipeline

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontFamily":"Arial, Helvetica, sans-serif","fontSize":"22px","lineColor":"#4d4d4d","edgeLabelBackground":"#ffffff"},"flowchart":{"padding":18,"nodeSpacing":40,"rankSpacing":95,"curve":"basis","htmlLabels":true}}}%%
flowchart TB
  subgraph A["<b>Edge and cloud</b>&nbsp;&nbsp;&nbsp;"]
    direction LR
    e(["&nbsp;<b>Edge agent</b>&nbsp;"]) -->|"1 readings"| i["&nbsp;<b>Ingest</b>&nbsp;"]
    i -->|"2 latency"| s["&nbsp;<b>Scheduler</b>&nbsp;"]
  end
  subgraph B["<b>Proof and chain</b>&nbsp;&nbsp;&nbsp;"]
    direction LR
    w{{"&nbsp;<b>Groth16 proof</b>&nbsp;"}} -->|"4 submit"| x(["&nbsp;<b>Sui verifies</b>&nbsp;"])
    x -->|"5 settle"| r[("&nbsp;<b>Reward or penalty</b>&nbsp;")]
  end
  A -->|"3 job"| B

  classDef edge fill:#f8cecc,stroke:#b85450,color:#3d0d0b,stroke-width:2px
  classDef cloud fill:#fff2cc,stroke:#d6b656,color:#3d2c00,stroke-width:2px
  classDef proof fill:#d5e8d4,stroke:#82b366,color:#14300f,stroke-width:2px
  classDef chain fill:#dae8fc,stroke:#6c8ebf,color:#132a4a,stroke-width:2px
  class e edge
  class i,s cloud
  class w proof
  class x,r chain
  style A fill:#fffaf0,stroke:#d6b656,stroke-width:2px,stroke-dasharray:6 4
  style B fill:#f3f9f1,stroke:#82b366,stroke-width:2px,stroke-dasharray:6 4
  linkStyle 0,1,2,3,4 stroke:#4d4d4d,stroke-width:2.5px
```

| Service            | Responsibility                                                                                                                                                                                                                                                        | Scales by                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `api-gateway`      | Auth (JWT), agreements, sealed deployment registration, negotiation, proof ledger, evaluation KPIs, `/metrics`                                                                                                                                                        | replicas behind a load balancer                 |
| `telemetry-ingest` | Authenticates edge nodes, rejects raw identifiers, measures sensor-to-cloud latency, writes a MongoDB time-series collection, forwards edge alerts                                                                                                                    | replicas (stateless)                            |
| `edge-agent`       | Simulated edge gateway replaying Kaggle-shaped data: int8 ECG beat classifier, vital-sign rules, battery-aware sampling, store-and-forward uplink                                                                                                                     | one per gateway                                 |
| `scheduler`        | Detects finished SLA periods and enqueues proofs exactly once (idempotent claim), re-queues stale jobs, marks lapsed periods                                                                                                                                          | replicas (idempotent)                           |
| `prover-worker`    | Aggregates period telemetry, opens the sealed deployment, checks the SLA, builds the witness, proves and verifies Groth16, and submits to Sui when configured                                                                                                         | **horizontal**: `--scale prover-worker=N` / HPA |
| `taskmanager`      | Persists results (proof ledger, period state, negotiation candidates), worker heartbeats and alerts                                                                                                                                                                   | replicas                                        |
| `oracle`           | Evidence oracle: attests each ended period's metrics commitment with the gateway key on `oracle::EvidenceBoard`, so a proof must open what ingest recorded                                                                                                            | single (one signer)                             |
| `iot-bridge`       | AWS IoT Core device management: provisions things with their own X.509 certificate and least-privilege policy, writes SLA terms to the `sla` Device Shadow, turns lifecycle events into availability, pseudonymises `sla/<thing>/telemetry` and forwards it to ingest | single (one MQTT subscriber)                    |
| `chain-indexer`    | Follows `zk_sla` events over gRPC and projects them onto the off-chain mirror                                                                                                                                                                                         | single                                          |

Packages: `evidence` (the period-to-witness reduction shared by prover workers and the oracle), `shared-configs` (env schemas, queue and collection names), `shared-connections` (MongoDB, RabbitMQ with dead-lettering, schema bootstrap), `shared-entities` (domain types), `shared-utils` (logging, AES-256-GCM sealing, HMAC pseudonyms, statistics), `datasets` (Kaggle adapters and a bundled sample of real rows), and `sui-client` (gRPC transactions and events).

### Privacy boundaries

- Edge agents send `deviceRef = HMAC(PSEUDONYM_KEY, deviceId)` only. Ingest rejects anything that is not a 32-hex pseudonym.
- The deployment (device IDs, locations, sensor configuration, salt) is sealed with AES-256-GCM. Only its Poseidon commitment is published, and only prover workers hold `SEAL_KEY`.
- Offer figures for negotiation are sealed the same way. Consumers see a label and a commitment.

## Edge simulation and MCP

[`edge/`](edge) is a Python package for the hospital side, built on the patterns of the ESP32 mock services and the MCP device servers:

- `zk-sla-simulator`: virtual ESP32 sensors ([edge/devices.yaml](edge/devices.yaml)) with per-device `/api/devices/<id>/core/...` and `/device/capability` routes. They replay rows of the Kaggle vitals and MIT-BIH beats: ECG, temperature, and blood pressure with pulse. Kinds no public dataset backs (SpO2, glucose, cameras) are refused rather than invented. Faults (`offline`, `drop`, `delay`) reproduce SLA breaches.
- `zk-sla-gateway`: polls the sensors on their intervals and uplinks either to telemetry-ingest (HMAC pseudonyms, the same as `shared-utils`) or to AWS IoT Core on `sla/<thing>/telemetry`.
- `zk-sla-edge-mcp`: MCP server (stdio) for LLM agents with the tools `list_devices`, `device_capability`, `read_sensor`, `set_sleep`, `sleep_impact`, `sla_status`, `device_availability` and `inject_fault` (test benches only, `EDGE_ALLOW_FAULTS=1`).
- `zk-sla-agents`: AI agents for SLA management. The crew runs a feedback control loop over the MCP server, not MAPE-K: the SLA terms and the operator intent are the setpoint, and each round measures again after acting. **Sense** (AI agent) measures the fleet and the SLA KPIs with read-only tools. **Control** (AI agent) compares the measurement with the setpoint and submits the smallest corrective plan of `set_sleep` steps, or an empty plan when no error remains. **Verify** (AI agent) checks each step with `sleep_impact` and `sla_status`, and approves or rejects it with a reason. **Actuate** applies the approved steps only, in the virtual simulated ward, so no model ever holds a tool that changes a device. The loop ends when Control finds no error or after `--max-rounds` (default 3). Default model `claude-opus-5-5` (override with `AGENT_MODEL`); refused turns fall back server-side.

```bash
cd edge && pip install -e .[dev] && pytest
zk-sla-simulator --devices devices.yaml --data ../data
ANTHROPIC_API_KEY=... zk-sla-agents "Bed 03 sleeps until 06:00: save battery on sensors the SLA allows"
docker compose --profile demo --profile edge up --build   # seed + Python edge gateway streaming the virtual sensors
```

## Scale benchmark

[`bench/scale.mjs`](bench/scale.mjs) loads the services with Kaggle-derived traffic on a real RabbitMQ broker and a real `mongod`. It writes its CSVs next to the circuit benchmarks in `zk-circuits/benchmark/results`.

```bash
pnpm build
node bench/scale.mjs broker    # queue throughput and latency vs 1-16 consumer processes
node bench/scale.mjs ingest    # telemetry-ingest replicas x client concurrency, MongoDB time series
node bench/scale.mjs provers   # SLA periods on RabbitMQ proven by 1-16 Groth16 worker processes
```

## Datasets (Kaggle)

| Dataset                                                                                                                        | Used for                                                                                                  | License          |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ---------------- |
| [ziya07/healthcare-iot-data](https://www.kaggle.com/datasets/ziya07/healthcare-iot-data) (`healthcare_iot_target_dataset.csv`) | Wearable vitals (temperature, blood pressure, heart rate) and device battery, replayed by edge agents     | CC0              |
| [shayanfazeli/heartbeat](https://www.kaggle.com/datasets/shayanfazeli/heartbeat) (`mitbih_train.csv`)                          | MIT-BIH ECG beats (187 samples at 125 Hz, classes N/S/V/F/Q) for training the edge classifier             | see dataset page |
| [colabsss/green-iot-edge-resource-dataset](https://www.kaggle.com/datasets/colabsss/green-iot-edge-resource-dataset)           | Edge-node latency, resources and QoS, aggregated into per-node capability profiles for negotiation offers | CC0              |

```bash
pnpm datasets:fetch   # needs the Kaggle CLI and credentials; writes ./data
```

Without the CSVs, the services and tests read [packages/datasets/fixtures](packages/datasets/fixtures): real rows cut from the same files by [make-fixtures.py](packages/datasets/scripts/make-fixtures.py) (every k-th row, so each sample keeps the dataset's class balance). No reading is generated. Pass `DATASET_DIR=../../data` to run the edge-agent tests on the full MIT-BIH set.

## Running

`@zk-sla/circuits` comes from the private zk-circuits repository. Image builds read it with a token that has read access to that repository: export it as `ZK_CIRCUITS_TOKEN` before `docker compose build`, and store it as the `ZK_CIRCUITS_TOKEN` secret for CI.

```bash
cp .env.example .env                      # replace secrets outside local dev
docker compose up --build                 # core stack: gateway :8080, ingest :8081, RabbitMQ UI :15672
docker compose --profile demo up --build  # + seed SLA/offer/request and two edge gateways streaming telemetry
docker compose up --scale prover-worker=4 # scale the proving pool
docker compose --profile aws up --build    # + AWS IoT bridge (AWS credentials, bridge certificate in ./iot)
```

The demo SLA uses 2-minute periods. After the first period ends, the scheduler queues a proof and a worker proves it. `GET /api/kpis` then reports proof generation and verification time, proof size, SLA compliance rate, telemetry latency and gas.

### On-chain mode

1. Deploy [contracts](https://github.com/Shaker-Genopole/contracts) with `scripts/deploy.sh`.
2. Set `SUI_PACKAGE_ID`, `SUI_VERIFIER_REGISTRY_ID`, `SUI_GRPC_URL` and the provider's `SUI_PRIVATE_KEY`.
3. Create the agreement on chain and pass its object ID as `onChainId`.

Workers then call `zk_sla::sla::submit_proof` and record the transaction digest and gas. Start `chain-indexer` with `--profile chain` to mirror the chain events.

## Development

```bash
pnpm install
pnpm build
pnpm test    # unit tests + real Groth16 proving + gateway/prover integration on in-memory MongoDB
```

The first `pnpm test` downloads a MongoDB binary for the integration test.

## License

MIT
