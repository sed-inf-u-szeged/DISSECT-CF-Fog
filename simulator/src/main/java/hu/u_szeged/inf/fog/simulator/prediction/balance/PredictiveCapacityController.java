package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.application.CapacityLifecycleExecutor;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalLong;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Collectors;

/** S03/S04 -> S05/S06 -> S07. Explicit calls after the model barrier, never its own Timed loop. */
public final class PredictiveCapacityController {
    /** Simulator-thread observations. Implementations must not advance time or change native state. */
    public interface Recorder {
        void planned(String decisionId, CapacityBalancePolicy.Plan plan, List<DeviceInput> devices,
                boolean samplingEnded, boolean producersSettled, Set<String> terminalQuietNodes,
                CapacityLifecycleExecutor execution);
        void applied(String decisionId, CapacityBalancePolicy.Plan plan, List<NodeStateSnapshot> after,
                CapacityLifecycleExecutor execution);
    }
    public static final class DeviceInput {
        public final String deviceId;
        public final ForecastSnapshot forecast;
        public final MobilityForecastAdapter.ConnectionObservation connection;
        public DeviceInput(String deviceId, ForecastSnapshot forecast, MobilityForecastAdapter.ConnectionObservation connection) {
            this.deviceId = deviceId; this.forecast = forecast; this.connection = connection;
        }
    }
    private static final class History {
        OptionalLong low = OptionalLong.empty(), change = OptionalLong.empty(), unmet = OptionalLong.empty();
        OptionalLong idle = OptionalLong.empty(), waiting = OptionalLong.empty();
        String signature;
        long completedTasks = -1, completedBytes = -1;
        BalanceInput.History snapshot() { return new BalanceInput.History(low, change, unmet, idle, waiting); }
    }
    public final CapacityLifecycleExecutor execution;
    private final String runId;
    private final CapacityControlConfig config;
    private final List<ComputingAppliance> nodes;
    private final Recorder recorder;
    private final Map<String, History> history = new LinkedHashMap<>();
    private CapacityBalancePolicy.Plan latestPlan;
    private long round, lastStep = -1;

    public PredictiveCapacityController(String runId, CapacityControlConfig config, List<ComputingAppliance> nodes) {
        this(runId, config, nodes, null);
    }

    public PredictiveCapacityController(String runId, CapacityControlConfig config, List<ComputingAppliance> nodes,
            Recorder recorder) {
        this.runId = runId; this.config = config; this.nodes = List.copyOf(nodes);
        this.recorder = recorder;
        // Check startup assumptions even when an initially empty node needs no additions.
        for (ComputingAppliance node : nodes) {
            if (node.applications.size() != 1) { throw new IllegalArgumentException("One application per node required"); }
            Application app = node.applications.get(0);
            double ideal = Math.ceil(app.instance.va.getStartupProcessing() / app.instance.arc.getRequiredProcessingPower());
            if (!Double.isFinite(ideal) || ideal < 0 || config.startupDelayMs < ideal
                    || app.instance.va.getBgNetworkLoad() != 0) {
                throw new IllegalArgumentException("Invalid full startup assumption or unsupported remote image: " + node.name);
            }
        }
        execution = new CapacityLifecycleExecutor(runId, config.budget.processingPerMs, config.budget.memoryBytes,
                config.drainGraceMs, nodes);
        for (ComputingAppliance node : nodes) {
            History h = new History(); h.signature = signature(NodeStateReader.read(node)); history.put(node.name, h);
        }
    }

    public CapacityBalancePolicy.Plan latestPlan() { return latestPlan; }
    public long decisionCount() { return round; }
    public BalanceInput.History history(String nodeId) { return history.get(nodeId).snapshot(); }

    /** producersSettled must include buffered/in-flight device uploads, not just generation end. */
    public void step(Function<String, ForecastSnapshot> workload, List<DeviceInput> devices,
            boolean samplingEnded, boolean producersSettled) {
        if (execution.isFinished()) { return; }
        execution.checkHealthy();
        long now = Timed.getFireCount();
        if (now <= lastStep) { throw new IllegalArgumentException("One fresh control step per simulation boundary"); }
        if (producersSettled && !samplingEnded) { throw new IllegalArgumentException("Terminal drain before sampling ended"); }
        lastStep = now;
        Map<String, NodeStateSnapshot> snapshots = new LinkedHashMap<>();
        for (ComputingAppliance node : nodes) {
            NodeStateSnapshot snapshot = NodeStateReader.read(node); snapshots.put(node.name, snapshot);
            History h = history.get(node.name);
            String signature = signature(snapshot);
            if (!signature.equals(h.signature)) { h.change = OptionalLong.of(now); h.signature = signature; }
        }
        List<MobilityForecastAdapter.Service> services = new ArrayList<>();
        for (Application app : Application.allApplications) {
            NodeStateSnapshot snapshot = snapshots.get(app.computingAppliance.name);
            if (snapshot != null) { services.add(new MobilityForecastAdapter.Service(snapshot, app.name)); }
        }
        Set<String> seen = new LinkedHashSet<>();
        List<MobilityForecastAdapter.Result> mobility = new ArrayList<>();
        for (DeviceInput device : devices) {
            if (!seen.add(device.deviceId)) { throw new IllegalArgumentException("Duplicate device input"); }
            ForecastSnapshot f = samplingEnded ? ForecastSnapshot.unavailable(ForecastSnapshot.Kind.POSITION,
                    runId, device.deviceId, ForecastSnapshot.Status.SAMPLING_ENDED, OptionalLong.of(now)) : device.forecast;
            mobility.add(MobilityForecastAdapter.read(f, runId, device.deviceId, now, config.demand.forecastHorizonMs,
                    Optional.ofNullable(device.connection), services, config.boundaryMarginMeters));
        }
        List<NodeDemandEstimator.Demand> demands = new ArrayList<>();
        Set<String> terminalQuiet = new LinkedHashSet<>();
        for (ComputingAppliance node : nodes) {
            NodeStateSnapshot snapshot = snapshots.get(node.name);
            History h = history.get(node.name);
            ForecastSnapshot forecast = samplingEnded ? ForecastSnapshot.unavailable(ForecastSnapshot.Kind.QUEUED_BYTES,
                    runId, node.name, ForecastSnapshot.Status.SAMPLING_ENDED, OptionalLong.of(now)) : workload.apply(node.name);
            BalanceInput.Timing timing = execution.reassessmentTiming(node.name, config.startupDelayMs);
            NodeDemandEstimator.Demand d = NodeDemandEstimator.estimate(
                    new BalanceInput(runId, now, snapshot, forecast, mobility, timing, h.snapshot()), config.demand);
            // These timers describe observed work, independently of forecast availability/quality.
            boolean idle = d.estimable && snapshot.queuedBytes == 0 && snapshot.runningTasks == 0
                    && snapshot.incomingTransfers == 0 && d.reservedCapacity > 0
                    && snapshot.applications.get(0).computeInstances.stream()
                        .filter(v -> v.allocated.isPresent()).allMatch(v -> v.ready && !v.busy && v.state.equals("RUNNING"));
            boolean waiting = d.estimable && snapshot.queuedBytes > 0 && d.reservedCapacity == 0;
            boolean completedSinceLastStep = h.completedTasks != snapshot.completedTasks
                    || h.completedBytes != snapshot.completedTaskBytes;
            h.idle = idle ? !completedSinceLastStep && h.idle.isPresent() ? h.idle : OptionalLong.of(now) : OptionalLong.empty();
            h.completedTasks = snapshot.completedTasks;
            h.completedBytes = snapshot.completedTaskBytes;
            h.waiting = waiting ? h.waiting.isPresent() ? h.waiting : OptionalLong.of(now) : OptionalLong.empty();
            // Count observed low-demand time, not merely a low requested target after shrink guards.
            boolean low = d.estimable && d.workload.status == ForecastSnapshot.Status.AVAILABLE
                    && d.workRequestedCapacity < d.reservedCapacity && d.expectedArrivals == 0
                    && snapshot.incomingTransfers == 0 && !d.reasons.contains(NodeDemandEstimator.Reason.MOBILITY_UNCERTAIN);
            h.low = low ? h.low.isPresent() ? h.low : OptionalLong.of(now) : OptionalLong.empty();
            d = NodeDemandEstimator.estimate(new BalanceInput(runId, now, snapshot, forecast, mobility,
                    timing, h.snapshot()), config.demand);
            demands.add(d);
            if (producersSettled && snapshot.queuedBytes == 0 && snapshot.incomingTransfers == 0) { terminalQuiet.add(node.name); }
        }
        latestPlan = CapacityBalancePolicy.plan(demands, config.budget, round);
        String decisionId = runId + "/capacity/" + round;
        if (recorder != null) {
            recorder.planned(decisionId, latestPlan, devices, samplingEnded, producersSettled, terminalQuiet, execution);
        }
        round++;
        execution.apply(decisionId, latestPlan, terminalQuiet);
        for (CapacityBalancePolicy.NodeAllocation item : latestPlan.nodes) {
            String id = item.demand.input.node.nodeId; History h = history.get(id);
            boolean unmet = item.allocatedTarget < item.requestedCapacity
                    || item.demand.reasons.contains(NodeDemandEstimator.Reason.CLEARANCE_TARGET_UNMET);
            h.unmet = unmet ? h.unmet.isPresent() ? h.unmet : OptionalLong.of(now) : OptionalLong.empty();
            String signature = signature(NodeStateReader.read(nodes.stream().filter(n -> n.name.equals(id)).findFirst().orElseThrow()));
            if (!signature.equals(h.signature)) { h.change = OptionalLong.of(now); h.signature = signature; }
        }
        execution.finishIfSettled(producersSettled);
        if (recorder != null) {
            List<NodeStateSnapshot> after = nodes.stream().map(NodeStateReader::read).collect(Collectors.toList());
            recorder.applied(decisionId, latestPlan, after, execution);
        }
    }

    private static String signature(NodeStateSnapshot node) {
        return node.applications.stream().flatMap(a -> a.computeInstances.stream())
                .filter(v -> v.allocated.isPresent()).map(v -> v.id + ":" + v.allocated.get().totalProcessingPerMs
                        + ":" + v.allocated.get().memoryBytes).sorted().collect(Collectors.joining(","));
    }
}
