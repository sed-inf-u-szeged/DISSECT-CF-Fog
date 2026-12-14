# W07G: predictive broker readiness

This stage adds a small causal controller to the existing simulator. It retains
the per-device LSTM training/evaluation workflow, reactive StableConnection
association and reactive Pliant task offloading. It does not replace the workload
predictors or implement task migration, MPC, or reinforcement learning.

## Decision process

At each 60-second observation, consume the already-issued ConstantVelocity
position forecast. This forecast uses observed positions, not future route
waypoints. If the current node covers the forecast position, retain it.
Otherwise choose a serviceable node covering the predicted position, preferring
an already-running broker in the existing node order. Reserve that application's
broker until the forecast target plus 30 seconds. Wake it if necessary. Actual
device attachment still follows the original reactive coverage rule.

A reservation is separate from connected devices. A real attachment consumes
it; a changed prediction or ended device cancels it; a missed arrival expires it
after at most 90 seconds from the originating observation. Reservations prevent
idle shutdown only while live. Releasing a reservation permits the application's
normal shutdown check; it does not forcibly stop a broker serving other devices.
Expiry processing does not cancel an event while its deadline bucket is being
dispatched. Both expiry and cancellation at the exact deadline have integration
tests with the native simulator.

## Controlled comparison

Run from the repository root using the existing predictor Python environment:

```powershell
python predictor-ui/scripts/mobility/run_broker_warmup_validation.py --project-root . --seeds 42 43 44
```

For each seed, run `reactive` and `cv-prewarm` separately. Both use 15 devices,
120 simulated minutes, 9 Hungarian fog cities plus Budapest cloud, 30-km fog
coverage, constant 100-byte/device/minute demand, and the same starting delays.
D0 and D9 follow Sopron–Szombathely–Sopron at 15 m/s; the remaining devices use
the same local routes at 4.1 m/s. Only broker readiness policy changes within
each pair. The route is a controlled straight-line simulator route, not a road
trace. These seeds vary starts and simulation randomness, not the city topology
or the family of travel routes.

HoldPosition, ConstantVelocity and mandatory per-device LSTM remain enabled.
Optional mobility and neural load models are disabled. The 120-minute duration
does not provide the 192-point load-prediction history; this stage is not a load
forecasting accuracy experiment. There is no claim that the best mobility or
load model has been selected.

## Measurements and acceptance

The existing model-replay, lifecycle, feature-isolation, byte-conservation and
UI-result-reader audits still run. The additional audit independently joins
each controller decision to the published CV forecast, recomputes coverage,
replays broker and connection events, checks lease bounds, and matches each
completed upload to generated demand. Every pair must have identical topology,
positions and demand, with zero event-time disconnection under prewarming and
at least one reservation consumed by a real connection.

* Connectivity: actual connection callbacks, including sub-minute gaps after
  first connection. This is simulator association availability, not a measured
  radio-network handover outage.
* Upload latency: generation complete to upload complete, including local
  buffering and transfer. This is **not end-to-end task completion latency**.
* Energy: native DISSECT IaaSEnergyMeter, 1-second refresh, fixed common window
  `[0, 120 simulated minutes]`; raw W·ms divided by 1,000 gives joules. It covers
  infrastructure physical-machine CPU, local disk and NIC models. Device
  batteries, external repositories and predictor-host electricity are excluded.
  Task draining after the common window is also excluded.
* Broker runtime: state transitions, both total duration and duration clipped
  to the common energy window. Earlier readiness is not automatically an energy
  saving; report measured energy and runtime separately.

Each run saves `broker_orchestration_events.jsonl`,
`broker_orchestration_summary.json`, `broker_orchestration_audit.json`, and
`device_upload_latency.csv`. The study saves `broker-warmup-report.json` and
`comparison.csv`, including source hashes and output paths. Only a fully
completed study prints `BROKER_WARMUP_VALIDATION_OK`. Failed/cancelled cases
retain their evidence and cannot be presented as passed.

## Windows UI acceptance

After applying W07G and rebuilding the Angular UI, run the existing
`hu.u_szeged.inf.fog.simulator.demo.simple.MobilityPredictorUi` entry point.
Click **15-device cross-city preset**, then select **Broker readiness →
Predictive · ConstantVelocity prewarm**. Keep the other preset values and
click **Run mobility**. The replay's **Broker readiness** section reports the
whole-run metrics; they do not change when scrubbing the timeline. Check D0/D9
outbound and return movement and both serving-city changes.

The paired CLI command is preferable for a reproducible comparison. A single
successful UI run checks the local integration but does not replace the paired
study. The Windows Electron rendering/click path needs a local user check even
when compilation and saved-result parsing pass on Linux.

## Relationship to the previous stage

W07F compared local movement with cross-city movement and exposed a reactive
broker wake-up gap. Preserve its failed strict connectivity gate as diagnostic
evidence. W07G asks a different question: does predictive readiness remove that
gap in otherwise identical travelling scenarios? A W07G report must not be
passed as W07F's `--previous-report` or used to bypass its source/evidence guard.

After the local UI check, prepare a separate 100-device scale protocol using
the now-frozen controller, then longer burst workloads and mobility-informed
load prediction. A joint workload/resource controller and energy optimization
remain later research milestones.
