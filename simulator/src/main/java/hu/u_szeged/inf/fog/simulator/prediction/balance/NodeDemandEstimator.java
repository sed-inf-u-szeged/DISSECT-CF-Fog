package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static hu.u_szeged.inf.fog.simulator.prediction.balance.BalanceInput.require;

import hu.u_szeged.inf.fog.simulator.application.MobilityTaskMetrics.TaskWork;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.ApplicationState;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.ComputeInstanceState;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.HostState;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.Resources;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.List;
import java.util.OptionalDouble;
import java.util.OptionalLong;
import java.util.PriorityQueue;
import java.util.Set;

/**
 * S05: deterministic, side-effect-free backlog clearance estimates under a retained-capacity
 * scenario. Uses native batch costs and dispatch times; does NOT simulate future arrivals,
 * native offloads, VM shutdowns or contention. Never invokes a simulator mutator or model.
 */
public final class NodeDemandEstimator {
    private NodeDemandEstimator() { }

    public enum Reason {
        FORECAST_UNAVAILABLE, MOBILITY_UNCERTAIN, ARRIVAL_PREPARATION, ARRIVAL_PROTECTION,
        INCOMING_TRANSFERS, HOLD_PERIOD, COOLDOWN, STALE_CHECKPOINT_RETAINED,
        STALE_STATE, UNSUPPORTED_APPLICATIONS, MISSING_INSTANCE_SPEC, UNSUPPORTED_RESOURCE_MODE,
        UNKNOWN_TASK, UNKNOWN_COMMITMENT, STARTUP_TIME_UNKNOWN, DISPATCH_UNAVAILABLE,
        ESTIMATION_LIMIT, HOST_NOT_READY, HOST_LIMIT, INSTANCE_LIMIT, CLEARANCE_TARGET_UNMET,
        NO_PARALLEL_GAIN, STARTUP_AFTER_FORECAST, IDEAL_RESERVED_RATE_ASSUMPTION
    }

    /** One proposed additional reservation. Cost is processing/ms, not a VM count or CPU-count sum. */
    public static final class Placement {
        public final int hostIndex;
        public final double processingPerMs;
        public final long memoryBytes;

        private Placement(int hostIndex, double processingPerMs, long memoryBytes) {
            this.hostIndex = hostIndex;
            this.processingPerMs = processingPerMs;
            this.memoryBytes = memoryBytes;
        }
    }

    public static final class Candidate {
        public final int capacity;
        public final List<Integer> retainedInstanceIds;
        public final List<Placement> additions;
        /** Current scenario: from decision time; prediction scenario: from its own target time. */
        public final double currentClearanceMs;
        public final OptionalDouble forecastClearanceMs;
        public final double pressure;

        private Candidate(List<Integer> retained, List<Placement> additions, double current,
                OptionalDouble future, long clearanceTargetMs) {
            retainedInstanceIds = List.copyOf(retained);
            this.additions = List.copyOf(additions);
            capacity = retained.size() + additions.size();
            currentClearanceMs = current;
            forecastClearanceMs = future;
            pressure = Math.max(current, future.orElse(0)) / clearanceTargetMs;
        }
    }

    public static final class Demand {
        public final BalanceInput input;
        public final BalanceInput.Config config;
        /** False means hold observed commitments; there is no usable clearance estimate. */
        public final boolean estimable;
        public final ForecastSnapshot workload;
        public final int reservedCapacity;
        public final int readyCapacity;
        public final int workRequestedCapacity;
        public final int requestedCapacity;
        public final int expectedArrivals;
        public final OptionalLong earliestArrivalAtMs;
        public final OptionalDouble currentComputeWork;
        public final OptionalDouble forecastQueueComputeWork;
        public final List<Candidate> candidates;
        public final Set<Reason> reasons;

        private Demand(Context c, boolean estimable, int workRequested, int requested,
                List<Candidate> candidates) {
            input = c.input;
            config = c.config;
            this.estimable = estimable;
            workload = c.forecast;
            reservedCapacity = c.reserved;
            readyCapacity = c.ready;
            workRequestedCapacity = workRequested;
            requestedCapacity = requested;
            expectedArrivals = c.arrivals;
            earliestArrivalAtMs = c.arrivalAt == Long.MAX_VALUE ? OptionalLong.empty()
                    : OptionalLong.of(c.arrivalAt);
            currentComputeWork = c.currentWork;
            forecastQueueComputeWork = c.forecastWork;
            this.candidates = List.copyOf(candidates);
            reasons = Collections.unmodifiableSet(EnumSet.copyOf(c.reasons));
        }

        public Candidate candidate(int capacity) {
            return candidates.stream().filter(c -> c.capacity == capacity).findFirst()
                    .orElseThrow(() -> new IllegalArgumentException("No candidate for capacity " + capacity));
        }

        public boolean hasActualQueue() { return input.node.queuedBytes > 0; }
    }

    public static Demand estimate(BalanceInput input, BalanceInput.Config config) {
        Context c = new Context(input, config);
        try {
            return c.estimate();
        } catch (Unavailable error) {
            c.reasons.add(error.reason);
            // Unknown is not a zero-work estimate. All existing commitments are retained.
            return new Demand(c, false, c.reserved, c.reserved, List.of());
        }
    }

    private static final class Unavailable extends RuntimeException {
        private static final long serialVersionUID = 1L;
        final Reason reason;
        Unavailable(Reason reason) { super(reason.name()); this.reason = reason; }
    }

    private static final class Slot {
        final int id;
        final double rate;
        final double readyAt;
        final double freeAt;
        final boolean strict;
        final boolean draining;
        final boolean pinned;
        Slot(int id, double rate, double readyAt, double freeAt, boolean strict, boolean draining, boolean pinned) {
            this.id = id;
            this.rate = rate;
            this.readyAt = readyAt;
            this.freeAt = freeAt;
            this.strict = strict;
            this.draining = draining;
            this.pinned = pinned;
        }
    }

    private static final class Lane {
        final Slot slot;
        final int order;
        double dispatch;
        Lane(Slot slot, int order, double dispatch) {
            this.slot = slot; this.order = order; this.dispatch = dispatch;
        }
    }

    private static final class Context {
        final BalanceInput input;
        final BalanceInput.Config config;
        final ForecastSnapshot forecast;
        final EnumSet<Reason> reasons = EnumSet.noneOf(Reason.class);
        final List<Slot> existing = new ArrayList<>();
        final List<Placement> additions = new ArrayList<>();
        ApplicationState app;
        int reserved, ready, arrivals;
        long arrivalAt = Long.MAX_VALUE;
        int pinned;
        long forecastBytes;
        double forecastOffset;
        double newDelay;
        double dispatchAnchor;
        OptionalDouble currentWork = OptionalDouble.empty();
        OptionalDouble forecastWork = OptionalDouble.empty();

        Context(BalanceInput input, BalanceInput.Config config) {
            this.input = input;
            this.config = config;
            require(input.workload.kind == ForecastSnapshot.Kind.QUEUED_BYTES, "Expected workload snapshot");
            forecast = WorkloadForecastAdapter.read(input.workload, input.runId, input.node.nodeId,
                    input.decisionMs, config.forecastHorizonMs);
            for (ApplicationState a : input.node.applications) {
                for (ComputeInstanceState vm : a.computeInstances) {
                    if (vm.allocated.isPresent()) { reserved++; }
                    if (vm.ready && vm.allocated.isPresent()) { ready++; }
                }
            }
        }

        Demand estimate() {
            if (input.node.observedAtMs != input.decisionMs) { unavailable(Reason.STALE_STATE); }
            if (reserved > 256) { unavailable(Reason.ESTIMATION_LIMIT); }
            if (input.node.applications.size() != 1) { unavailable(Reason.UNSUPPORTED_APPLICATIONS); }
            app = input.node.applications.get(0);
            if (app.instanceSpec.isEmpty()) { unavailable(Reason.MISSING_INSTANCE_SPEC); }
            Resources spec = app.instanceSpec.get().requested;
            validResources(spec, false);
            if (spec.minimumProcessing) { unavailable(Reason.UNSUPPORTED_RESOURCE_MODE); }
            require(app.queuedBytes >= 0 && app.incomingTransfers >= 0 && app.taskSpec.maxInputBytes > 0
                    && Double.isFinite(app.taskSpec.fullBatchComputeWork) && app.taskSpec.fullBatchComputeWork >= 0
                    && app.dispatchIntervalMs > 0, "Invalid task/schedule facts");
            readMobility();
            readSlots();
            readForecast();
            currentWork = OptionalDouble.of(finite(app.queuedBytes / (double) app.taskSpec.maxInputBytes
                    * app.taskSpec.fullBatchComputeWork + runningWork()));
            if (app.nextDispatchAtMs.isPresent() && app.nextDispatchAtMs.getAsLong() >= input.decisionMs) {
                dispatchAnchor = app.nextDispatchAtMs.getAsLong() - input.decisionMs;
            } else if (app.queuedBytes > 0 || forecastBytes > 0 || arrivals > 0 || app.incomingTransfers > 0) {
                unavailable(Reason.DISPATCH_UNAVAILABLE);
            }
            checkBatches(app.queuedBytes);
            checkBatches(forecastBytes);
            placeAdditional(spec);
            List<Candidate> candidates = new ArrayList<>();
            for (int n = pinned; n <= reserved + additions.size(); n++) { candidates.add(candidate(n)); }
            Candidate best = candidates.get(0);
            // First satisfying candidate; otherwise the smallest candidate with the best improvement.
            for (Candidate candidate : candidates) {
                if (candidate.pressure < best.pressure) { best = candidate; }
                if (candidate.pressure <= 1) { best = candidate; break; }
            }
            int workRequested = best.capacity;
            int requested = workRequested;
            if (best.pressure > 1) {
                reasons.add(Reason.CLEARANCE_TARGET_UNMET);
                Candidate last = candidates.get(candidates.size() - 1);
                if (last.capacity > best.capacity && last.pressure >= best.pressure) {
                    reasons.add(Reason.NO_PARALLEL_GAIN);
                } else if (input.timing.newInstanceDelayMs.isPresent()) {
                    if (reserved + additions.size() >= config.maxInstancesPerNode) {
                        reasons.add(Reason.INSTANCE_LIMIT);
                    } else { reasons.add(Reason.HOST_LIMIT); }
                }
            }
            if (arrivals > 0) {
                requested = Math.max(requested, Math.max(reserved, 1));
                reasons.add(Reason.ARRIVAL_PREPARATION);
                if (reserved > workRequested) { reasons.add(Reason.ARRIVAL_PROTECTION); }
            }
            if (app.incomingTransfers > 0) {
                requested = Math.max(requested, Math.max(reserved, 1));
                reasons.add(Reason.INCOMING_TRANSFERS);
            }
            if (requested < reserved && !mayShrink()) { requested = reserved; }
            if (requested > reserved + additions.size()) {
                requested = reserved + additions.size();
                reasons.add(Reason.HOST_LIMIT);
            }
            reasons.add(Reason.IDEAL_RESERVED_RATE_ASSUMPTION);
            return new Demand(this, true, workRequested, requested, candidates);
        }

        void readMobility() {
            Set<String> devices = new HashSet<>();
            for (MobilityForecastAdapter.Result result : input.mobility) {
                require(devices.add(result.forecast.subjectId), "Duplicate mobility device");
                ForecastSnapshot f = result.forecast.at(input.runId, result.forecast.subjectId,
                        input.decisionMs, config.forecastHorizonMs);
                boolean knownConnection = result.connectionStatus == MobilityForecastAdapter.ConnectionStatus.ESTIMATED
                        || result.connectionStatus == MobilityForecastAdapter.ConnectionStatus.NONE_COVERED;
                if (result.decisionMs != input.decisionMs || f.status != ForecastSnapshot.Status.AVAILABLE
                        || !knownConnection) {
                    reasons.add(Reason.MOBILITY_UNCERTAIN);
                    continue;
                }
                if (result.estimatedConnection.isPresent()
                        && result.estimatedConnection.get().nodeId.equals(input.node.nodeId)
                        && result.estimatedConnection.get().applicationId.equals(app.applicationId)
                        && (result.change == MobilityForecastAdapter.Change.CONNECT
                            || result.change == MobilityForecastAdapter.Change.SWITCH)) {
                    arrivals++;
                    arrivalAt = Math.min(arrivalAt, f.prediction.get().targetMs);
                }
            }
        }

        void readSlots() {
            Set<Integer> ids = new HashSet<>();
            Set<Integer> startingIds = new HashSet<>();
            Set<Integer> allocatedIds = new HashSet<>();
            long busy = 0;
            for (ComputeInstanceState vm : app.computeInstances) {
                require(ids.add(vm.id), "Duplicate instance ID");
                if (vm.allocated.isEmpty()) {
                    if (vm.busy || vm.ready || !(vm.state.equals("SHUTDOWN") || vm.state.equals("DESTROYED"))) {
                        unavailable(Reason.UNKNOWN_COMMITMENT);
                    }
                    continue;
                }
                Resources resources = vm.allocated.get();
                allocatedIds.add(vm.id);
                validResources(resources, false);
                boolean draining = input.timing.drainingInstanceIds.contains(vm.id);
                double readyAt = 0, freeAt = 0;
                if (!vm.ready) {
                    startingIds.add(vm.id);
                    Long expected = input.timing.startingReadyAtMs.get(vm.id);
                    if (expected == null || expected < input.decisionMs) { unavailable(Reason.STARTUP_TIME_UNKNOWN); }
                    readyAt = expected - input.decisionMs;
                    freeAt = readyAt;
                }
                if (vm.busy) {
                    busy++;
                    if (!vm.ready || vm.taskWork.isEmpty()) { unavailable(Reason.UNKNOWN_TASK); }
                    TaskWork work = vm.taskWork.get();
                    if (!work.registered || work.accountedAtMs.isEmpty()
                            || work.accountedAtMs.getAsLong() > input.decisionMs) { unavailable(Reason.UNKNOWN_TASK); }
                    // Rates between checkpoint and decision are not recorded: do NOT subtract guessed progress.
                    if (work.accountedAtMs.getAsLong() < input.decisionMs) {
                        reasons.add(Reason.STALE_CHECKPOINT_RETAINED);
                    }
                    freeAt = duration(work.remainingComputeWork, resources.totalProcessingPerMs);
                }
                boolean fixed = vm.busy || !vm.ready || draining;
                if (fixed) { pinned++; }
                existing.add(new Slot(vm.id, resources.totalProcessingPerMs, readyAt, freeAt,
                        vm.busy || !vm.ready, draining, fixed));
            }
            if (busy != app.runningTasks) { unavailable(Reason.UNKNOWN_TASK); }
            require(startingIds.containsAll(input.timing.startingReadyAtMs.keySet())
                    && allocatedIds.containsAll(input.timing.drainingInstanceIds), "Timing references inapplicable instance");
        }

        double runningWork() {
            double total = 0;
            for (ComputeInstanceState vm : app.computeInstances) {
                if (vm.busy) { total += vm.taskWork.get().remainingComputeWork; }
            }
            return finite(total);
        }

        void readForecast() {
            if (forecast.status != ForecastSnapshot.Status.AVAILABLE) {
                reasons.add(Reason.FORECAST_UNAVAILABLE);
                return;
            }
            double bytes = forecast.prediction.get().queuedBytes.getAsDouble();
            // Reserve whole input bytes for batching; never silently wrap a large double to long.
            if (!Double.isFinite(bytes) || bytes < 0 || bytes >= Long.MAX_VALUE) { unavailable(Reason.ESTIMATION_LIMIT); }
            forecastBytes = (long) Math.ceil(bytes);
            forecastOffset = forecast.prediction.get().targetMs - input.decisionMs;
            forecastWork = OptionalDouble.of(finite(forecastBytes / (double) app.taskSpec.maxInputBytes
                    * app.taskSpec.fullBatchComputeWork));
        }

        void placeAdditional(Resources spec) {
            int limit = Math.max(0, config.maxInstancesPerNode - reserved);
            if (input.timing.newInstanceDelayMs.isEmpty()) {
                reasons.add(Reason.STARTUP_TIME_UNKNOWN);
                return;
            }
            newDelay = input.timing.newInstanceDelayMs.getAsLong();
            if ((forecastWork.isPresent() && newDelay >= forecastOffset)
                    || (arrivals > 0 && newDelay >= arrivalAt - input.decisionMs)) {
                reasons.add(Reason.STARTUP_AFTER_FORECAST);
            }
            List<HostState> hosts = new ArrayList<>(input.node.hosts);
            hosts.sort(Comparator.comparingInt(h -> h.index));
            Set<Integer> indexes = new HashSet<>();
            for (HostState host : hosts) {
                require(indexes.add(host.index), "Duplicate host index");
                validResources(host.total, false);
                validResources(host.free, true);
                if (!host.state.equals("RUNNING")) { reasons.add(Reason.HOST_NOT_READY); continue; }
                if (host.free.memoryBytes == 0) { continue; }
                if (spec.processingPerCorePerMs > host.total.processingPerCorePerMs) { continue; }
                double compute = host.free.totalProcessingPerMs;
                long memory = host.free.memoryBytes;
                while (additions.size() < limit && fits(compute, spec.totalProcessingPerMs)
                        && memory >= spec.memoryBytes) {
                    additions.add(new Placement(host.index, spec.totalProcessingPerMs, spec.memoryBytes));
                    compute = Math.max(0, compute - spec.totalProcessingPerMs);
                    memory -= spec.memoryBytes;
                }
            }
        }

        boolean mayShrink() {
            boolean permitted = true;
            // Missing forecasts are not zero demand. This first planner preserves capacity on fallback.
            if (forecast.status != ForecastSnapshot.Status.AVAILABLE || reasons.contains(Reason.MOBILITY_UNCERTAIN)) {
                permitted = false;
            }
            if (input.history.lowDemandSinceMs.isEmpty()
                    || input.decisionMs - input.history.lowDemandSinceMs.getAsLong() < config.scaleDownHoldMs) {
                reasons.add(Reason.HOLD_PERIOD); permitted = false;
            }
            if (input.history.lastCapacityChangeMs.isEmpty()
                    || input.decisionMs - input.history.lastCapacityChangeMs.getAsLong() < config.cooldownMs) {
                reasons.add(Reason.COOLDOWN); permitted = false;
            }
            return permitted;
        }

        Candidate candidate(int capacity) {
            List<Slot> slots = new ArrayList<>();
            List<Integer> retained = new ArrayList<>();
            int idle = Math.min(capacity, reserved) - pinned;
            for (Slot slot : existing) {
                if (slot.pinned || idle-- > 0) { slots.add(slot); retained.add(slot.id); }
            }
            List<Placement> extra = additions.subList(0, Math.max(0, capacity - reserved));
            for (Placement placement : extra) {
                slots.add(new Slot(-1, placement.processingPerMs, newDelay, newDelay, true, false, false));
            }
            double current = clearance(slots, app.queuedBytes, 0);
            OptionalDouble future = forecastWork.isPresent()
                    ? OptionalDouble.of(clearance(slots, forecastBytes, forecastOffset)) : OptionalDouble.empty();
            return new Candidate(retained, extra, current, future, config.clearanceTargetMs);
        }

        double clearance(List<Slot> slots, long bytes, double from) {
            double finish = from;
            PriorityQueue<Lane> lanes = new PriorityQueue<>(Comparator.comparingDouble((Lane l) -> l.dispatch)
                    .thenComparingInt(l -> l.order));
            for (int i = 0; i < slots.size(); i++) {
                Slot slot = slots.get(i);
                // Only running work contributes when there are no waiting bytes; boot alone is not backlog.
                if (slot.pinned && slot.readyAt == 0 && slot.strict) { finish = Math.max(finish, slot.freeAt); }
                if (!slot.draining) {
                    double available = Math.max(from, slot.freeAt);
                    lanes.add(new Lane(slot, i, dispatch(available, slot.strict && slot.freeAt >= from)));
                }
            }
            if (bytes > 0 && lanes.isEmpty()) { return Double.POSITIVE_INFINITY; }
            long remaining = bytes;
            while (remaining > 0) {
                long batch = Math.min(remaining, app.taskSpec.maxInputBytes);
                Lane lane = lanes.remove();
                double work = app.taskSpec.fullBatchComputeWork * (batch / (double) app.taskSpec.maxInputBytes);
                double duration = duration(work, lane.slot.rate);
                double end = finite(lane.dispatch + duration);
                finish = Math.max(finish, end);
                // Native zero-work callback is synchronous; a positive task cannot be reused until a later tick.
                lane.dispatch = duration == 0 ? lane.dispatch : dispatch(end, true);
                lanes.add(lane);
                remaining -= batch;
            }
            return finite(Math.max(0, finish - from));
        }

        double dispatch(double at, boolean strictlyAfter) {
            if (at < dispatchAnchor || (at == dispatchAnchor && !strictlyAfter)) { return dispatchAnchor; }
            double periods = (at - dispatchAnchor) / app.dispatchIntervalMs;
            return finite(dispatchAnchor + (strictlyAfter ? Math.floor(periods) + 1 : Math.ceil(periods))
                    * app.dispatchIntervalMs);
        }

        void checkBatches(long bytes) {
            long full = bytes / app.taskSpec.maxInputBytes;
            long count = full + (bytes % app.taskSpec.maxInputBytes == 0 ? 0 : 1);
            if (count > config.maxTaskBatches) { unavailable(Reason.ESTIMATION_LIMIT); }
        }
    }

    static void validResources(Resources resources, boolean allowZero) {
        // Native AlterableResourceConstraints clears the per-core rate when the
        // last CPU is reserved. That is a valid exhausted host, even with memory
        // left. VM requests/allocations and host totals still need a positive rate.
        boolean emptyCpu = allowZero && resources.cpuCount == 0 && resources.totalProcessingPerMs == 0;
        require(Double.isFinite(resources.cpuCount) && resources.cpuCount >= 0
                && Double.isFinite(resources.processingPerCorePerMs)
                && (resources.processingPerCorePerMs > 0
                    || (emptyCpu && resources.processingPerCorePerMs == 0))
                && Double.isFinite(resources.totalProcessingPerMs)
                && (allowZero ? resources.totalProcessingPerMs >= 0 : resources.totalProcessingPerMs > 0)
                && resources.memoryBytes >= 0,
                "Invalid resource facts: cpu=" + resources.cpuCount
                    + ", perCore=" + resources.processingPerCorePerMs
                    + ", total=" + resources.totalProcessingPerMs
                    + ", memory=" + resources.memoryBytes + ", allowZero=" + allowZero);
    }

    static boolean fits(double free, double cost) {
        return cost <= free || cost - free <= Math.ulp(Math.max(free, cost)) * 8;
    }

    private static double duration(double work, double rate) {
        return finite(work == 0 ? 0 : Math.max(1, Math.ceil(work / rate)));
    }

    private static double finite(double value) {
        // Integer simulation milliseconds beyond exact-double range are not estimated silently.
        if (!Double.isFinite(value) || value < 0 || value > 9007199254740991D) { unavailable(Reason.ESTIMATION_LIMIT); }
        return value;
    }

    private static void unavailable(Reason reason) { throw new Unavailable(reason); }
}
