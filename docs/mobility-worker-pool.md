# P01: independent mobility prediction workers

The simulator accepts 1, 2 or 4 Python prediction processes. A device always
belongs to `device_id % workers`. Its observation buffer, training windows,
scaler, candidate versions, forecasts and saved models remain isolated.
The default is one worker. The UI exposes the choice under Advanced settings.

## Execution and causality

- Java owns the shared simulation clock and all lifecycle decisions. Python
  subprocesses perform model computation; Java I/O threads only exchange data.
- One worker keeps the immediate, sequential request/response path. With two
  or four, each device submits at its actual observation event. The simulator
  joins the batch at the existing 60-second node sampling boundary, before
  node-load learning and before any submitted forecast's target can occur.
- Inputs and matured labels are the same as the single-worker run. Device
  streams remain ordered. Crossing a forecast target or mixing devices fails
  the run instead of publishing a completed result.
- This preserves the existing zero simulated compute-latency assumption for
  shadow mobility evaluation. It is not a real-time inference deadline model.
  A future joint controller must synchronize predictions at its own decision
  boundary and model delays explicitly if needed.
- CV broker prewarming, actual association, task offloading and node-load
  forecasting retain their existing execution paths. More prediction workers
  do not implement predictive node-load control.
- During parallel work, the live journal buffers at most one simulated-minute
  batch, then emits the original event order with completed forecast states.
  Wall-clock training may be longer than that simulated interval.

## Reproducible comparison

From the repository root in the existing Python/TensorFlow environment:

```powershell
python predictor-ui/scripts/mobility/run_mobility_worker_benchmark.py --devices 15 --workers 1 2 4 --repeats 1
```

This is the initial local acceptance run. For repeated measurements:

```powershell
python predictor-ui/scripts/mobility/run_mobility_worker_benchmark.py --devices 15 100 --workers 1 2 4 --repeats 3
```

Every case uses a fresh output directory, seed 42, 120 simulated movement
minutes, 30 km fog coverage, a Sopron–Szombathely return trip, constant
100-byte/minute device demand, CV prewarming, and TensorFlow intra-op/BLAS thread limits of one per worker.
TensorFlow inter-op concurrency is also one; runtime/I/O threads may still exist.
The 1/2/4 order rotates across repeats. Built-in mobility LSTM lifecycle and
position baselines are always included. Additional mobility comparisons are
off by default; `--comparison-models IMM/Kalman XGBoost TCN` enables them in
every case. Trained node-load models are not part of this benchmark.

The 1440-minute drain allowance is an upper bound for unfinished tasks; it
does not extend mobility sampling or add training labels.

Success requires `MOBILITY_MULTI_DEVICE_OK` and `WORKER_COMPARISON_OK`.
The final `P01_Worker_Results.zip` is a compact review bundle. Complete saved
models and histories remain under `simulator/sim_res/mobility-multi/<batch>`.

## Evidence and limits

- Each run reconstructs per-device histories, checks mature-label training,
  replays saved models, verifies lifecycle choices, validates the UI data and
  checks global accounting and broker metrics.
- `worker-pool.json` records assignment and PIDs; partition manifests prove
  exact device coverage. Timing rows record monotonic start/end times and PIDs.
  The comparison requires measured operation overlap for multiple workers.
- Cross-worker comparison requires identical physical outputs, histories,
  training controls and categorical decisions. Learned floating-point values
  permit relative tolerance `1e-8` and absolute tolerance `1e-7`. Run identities,
  per-run provenance hashes and measured execution times are normalized.
- `scaling.csv` separates simulation wall time from final replay audit time.
  Simulation includes worker startup, training and prediction. Compilation and
  final audit are excluded from that column. Final model audit remains serial.
  `bridge_wall_seconds` includes overlapping queue wait; never sum it as total
  runtime. Model-operation durations may also overlap across workers.
- Peak RSS is sampled every 0.25 seconds across the JVM and its worker process
  tree. It excludes the parent audit process and is a sampled peak.
- More workers use more memory and need not be faster. Select a setting from
  at least three repeated measurements on the target machine. Single-run
  timings establish feasibility, not a stable performance ranking.
- Infrastructure energy excludes predictor-host electricity. Worker speedup
  is not evidence of reduced simulated node energy or end-to-end energy.
- These tests do not improve model accuracy, guarantee arbitrary-trajectory
  prediction or qualify a learned model for serving.

## Developer checks

Run the Python protocol/configuration/comparison tests with the mobility
scripts directory on `PYTHONPATH`. `MobilityWorkerProcessTest` exercises real
subprocess routing, concurrent rendezvous, EOF, timeout and cancellation.
Build the Angular UI for template checks. Validate an actual UI live journal
using `test/check-shared-map-live.cjs` and `test/check-live-node-load.cjs`.

Keep W07H's `ResourceConsumption` rounding fix. The batch compiler snapshots
and recompiles the worker transport along with the simulator sources, so the
new class is included even when the existing dependency JAR predates P01.
