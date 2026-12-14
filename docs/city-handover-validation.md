# Controlled city handover and staged 100-device validation

> Historical W07F protocol. The 15-device experiment has since run and exposed
> a reactive broker wake-up gap; its strict connectivity gate did not pass.
> The current controller and paired study are documented in
> [broker-prewarm-validation.md](broker-prewarm-validation.md). The pending
> status and larger-stage commands below describe the original W07F plan;
> they are not evidence that those gates have subsequently passed.

Prepared 2026-11-20, after the W07E UI acceptance and publication at
`d55cfca0386cc59fd50ebc3f8522b51c1114de08`. The UI layout stays frozen.

## Status and scope

The configurations, runner and acceptance checks are implemented. The local
configuration tests, synthetic recorded-stream audit tests and real movement
geometry probe have passed. The probe does not execute hardware, connection,
upload or TensorFlow operations. The full paired pilot and 100-device runs
remain **pending execution on the user's configured simulator environment**.
Do not count generated fixtures or the geometry probe as successful simulations.

## Stage 1: paired 15-device pilot

Both cases use the original nine fog cities and Budapest cloud, their original
coordinates/hardware/network topology, the existing reactive StableConnection
policy and Pliant offloading. Only the explicitly selected devices' mobility
changes between the paired cases. The named trip is opt-in; old configurations
remain local and their general 10-km waypoint validation is unchanged.

| Setting | Control | Travelling |
| --- | --- | --- |
| Devices / starting placement | 15 / distributed round-robin | Identical |
| Seed | 42 by default | Identical |
| Movement duration | 120 simulated minutes | Identical |
| Drain allowance | Up to 1,440 further minutes | Identical |
| Fog access radius | 30 km | Identical |
| Workload | Constant 100 B/device/minute | Identical generated demand trace |
| Local movement | Official Nomadic, closed local loop, 4.1 m/s | Same for 13 local devices |
| D0 and D9 (start at Sopron) | Local loop | Sopron–Szombathely–Sopron, repeating, 15 m/s |
| Position models | HoldPosition, ConstantVelocity, per-device LSTM | Identical |
| Optional position models | Disabled | Disabled |
| Load models | ARIMA/LR configured; no neural load models | Identical |

Sopron and Szombathely are approximately 55.66 km apart in the simulator.
Two 30-km circles overlap. The trip follows the official Nomadic straight-line
movement between the actual city coordinates; it is a controlled route, not
an imported road network or measured commuting trace. The trip and local-loop
speeds are separate settings. The first two geometric boundary crossings are
about 34 and 96 minutes after movement starts. Actual connection times include
each device's seeded start delay and are taken from the recorded result.

The simulator knows the planned route. Prediction workers still receive only
already observed positions and motion fields, never the future waypoints.
This is a connection/data-flow correctness test, not evidence of general
forecasting accuracy or of prediction-controlled handover.

### Acceptance evidence

The existing runner must first pass sampling, final byte conservation, saved
model/lifecycle replay, feature isolation and UI-result-reader audits. The new
comparison then checks:

1. Both cases have identical topology, hardware, seed, duration and generated
   demand; only the city-trip fields differ. Event order at the same timestamp
   does not change the identity of a demand sample.
2. The control has no observed node changes. D0/D9 in the travelling case visit
   Sopron then Szombathely and return to Sopron; the other 13 devices remain at
   their original nodes.
3. No disconnected observation occurs after a device's first connection.
   Observations are one minute apart: this does not certify sub-minute seamless
   radio coverage or handover latency.
4. During simulation minutes 45–55, Sopron has fewer connected devices and
   completed device-upload arrivals than the control; Szombathely has more.
   Waiting queue bytes are reported separately and are not required to increase.

Newly uploaded device data goes to the new receiving node. Previously queued
or running tasks follow the existing execution/offload rules; they are not
automatically migrated with the device. No capacity or predictive controller
is introduced by this experiment.

## Run commands

Run from the existing project with its working Python environment, JDK, Node
and built simulator dependency JAR. The normal runner compiles the reviewed
Java sources into each isolated run. No UI rebuild is required.

```powershell
conda activate dissect-fog
Set-Location 'D:\Github\DISSECT-CF-Fog'
python predictor-ui/scripts/mobility/run_joint_validation.py --stage handover --project-root .
```

Expected terminal outcome: `JOINT_VALIDATION_OK stage=handover`. The printed
report directory contains `joint-validation-report.json`, `handover-events.csv`,
`node-arrival-comparison.csv`, `review.md` and `review.zip`. The small review ZIP
contains reports, configuration and log tails; full observations and saved
models remain in the original run directories. Failures are recorded as FAILED
and keep diagnostic material. Ctrl+C cancels only this runner's child processes.

The terminal prints two exact folders for **Open mobility results**. Open the
travelling result and inspect D0/D9 around minutes 45–55 and after their return;
compare node observations with the control. A 120-minute run is too short to
issue a 192-point ARIMA/LR load forecast or train a 287-point neural load model.
It must not be presented as a load-forecast benchmark.

## Stages 2 and 3

After reviewing the small pilot's results and cost, run the scale stage with
the exact report path printed by stage 1:

```powershell
python predictor-ui/scripts/mobility/run_joint_validation.py --stage scale100 --project-root . --previous-report 'FULL_PATH_TO_HANDOVER_REPORT.json'
```

This case uses **100 devices, 120 minutes**, the nine-city distributed setup,
20-km coverage, local Random walk (800 m, 2–6 m/s), periodic-burst workload,
and no optional mobility or neural load comparisons. The mandatory per-device
mobility LSTMs still train. More devices do not introduce cross-city travel.
Review JVM/worker wall time, sampled process-tree peak memory, audit completion
and saved-result opening. The memory measurement excludes Electron. Desktop
rendering and interaction performance need a separate visual check.

Only after this scale/cost review, run the full stage using the scale report:

```powershell
python predictor-ui/scripts/mobility/run_joint_validation.py --stage full100 --project-root . --previous-report 'FULL_PATH_TO_SCALE100_REPORT.json'
```

This uses 100 devices and **480 minutes**, with ARIMA, LR, LSTM, TCN, GRU and
PatchTST load forecasts. It covers initial training and an eligible second
training round. Completion does not imply qualification success, all possible
lifecycle transitions, or improved predictive performance. Additional mobility
comparisons remain disabled so scale is not confounded by extra model families.

Each stage records configuration, source hashes, exact outputs and performance.
A larger stage checks that its preceding evidence and source are unchanged.
Stages do not automatically chain into a more expensive experiment. Use
`--check-only` for configuration/evidence validation without execution. Explicit
`--seed 43` or `--seed 44` enables later replications; repeated execution of seed
42 must not be described as independent random seeds.

## Next research step

After these correctness/scale checks, build a separate held-out experiment
comparing load-history-only forecasts with mobility-informed demand forecasts
on scenarios with changing node arrivals. Keep model selection, held-out
evaluation, energy measurement and predictive resource control as separate
research milestones.
