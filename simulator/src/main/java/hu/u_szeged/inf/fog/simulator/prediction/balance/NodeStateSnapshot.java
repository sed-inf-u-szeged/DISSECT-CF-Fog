package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.u_szeged.inf.fog.simulator.application.MobilityTaskMetrics.TaskWork;
import java.util.List;
import java.util.Optional;
import java.util.OptionalDouble;
import java.util.OptionalInt;
import java.util.OptionalLong;

/**
 * Immutable observed state for one node. No forecast, policy target or live simulator
 * object is retained. Times are simulation milliseconds; data and memory are bytes.
 */
public final class NodeStateSnapshot {
    public final String nodeId;
    public final long observedAtMs;
    public final Optional<Position> position;
    public final Coverage deviceCoverage;
    public final List<HostState> hosts;
    public final List<ApplicationState> applications;
    /** Existing service dependency, separate from application compute capacity. */
    public final Optional<ComputeInstanceState> broker;
    public final long queuedBytes;
    public final long runningTasks;
    /** Full input of active tasks; this is NOT their remaining work. */
    public final long runningTaskInputBytes;
    public final long completedTasks;
    public final long completedTaskBytes;
    /** Count of incoming transfers, NOT their byte volume. */
    public final long incomingTransfers;
    /** Sum of last native task checkpoints; absent if any busy task is untracked. */
    public final OptionalDouble remainingComputeWork;

    NodeStateSnapshot(String nodeId, long observedAtMs, Optional<Position> position,
            Coverage deviceCoverage, List<HostState> hosts, List<ApplicationState> applications,
            Optional<ComputeInstanceState> broker) {
        this.nodeId = nodeId;
        this.observedAtMs = observedAtMs;
        this.position = position;
        this.deviceCoverage = deviceCoverage;
        this.hosts = List.copyOf(hosts);
        this.applications = List.copyOf(applications);
        this.broker = broker;
        long queued = 0, running = 0, activeBytes = 0, finished = 0, finishedBytes = 0, incoming = 0;
        for (ApplicationState app : this.applications) {
            queued = Math.addExact(queued, app.queuedBytes);
            running = Math.addExact(running, app.runningTasks);
            activeBytes = Math.addExact(activeBytes, app.runningTaskInputBytes);
            finished = Math.addExact(finished, app.completedTasks);
            finishedBytes = Math.addExact(finishedBytes, app.completedTaskBytes);
            incoming = Math.addExact(incoming, app.incomingTransfers);
        }
        queuedBytes = queued;
        runningTasks = running;
        runningTaskInputBytes = activeBytes;
        completedTasks = finished;
        completedTaskBytes = finishedBytes;
        incomingTransfers = incoming;
        double remaining = 0;
        boolean known = true;
        for (ApplicationState app : this.applications) {
            known &= app.remainingComputeWork.isPresent();
            remaining += app.remainingComputeWork.orElse(0);
        }
        remainingComputeWork = known && Double.isFinite(remaining)
                ? OptionalDouble.of(remaining) : OptionalDouble.empty();
    }

    public static final class Position {
        public final double latitudeDegrees;
        public final double longitudeDegrees;

        Position(double latitude, double longitude) {
            latitudeDegrees = latitude;
            longitudeDegrees = longitude;
        }
    }

    public enum CoverageKind { FINITE, UNBOUNDED, NOT_APPLICABLE, UNKNOWN }

    public static final class Coverage {
        public final CoverageKind kind;
        /** Present only for FINITE coverage. An absent value never means radius zero. */
        public final OptionalLong radiusMeters;

        Coverage(CoverageKind kind, OptionalLong radiusMeters) {
            this.kind = kind;
            this.radiusMeters = radiusMeters;
        }
    }

    /** One resource constraint copied by value; no cross-host CPU-count aggregation. */
    public static final class Resources {
        public final double cpuCount;
        public final double processingPerCorePerMs;
        public final double totalProcessingPerMs;
        public final long memoryBytes;
        public final boolean minimumProcessing;

        Resources(double cpuCount, double processingPerCorePerMs, double totalProcessingPerMs,
                long memoryBytes, boolean minimumProcessing) {
            this.cpuCount = cpuCount;
            this.processingPerCorePerMs = processingPerCorePerMs;
            this.totalProcessingPerMs = totalProcessingPerMs;
            this.memoryBytes = memoryBytes;
            this.minimumProcessing = minimumProcessing;
        }
    }

    public static final class HostState {
        /** Index in this snapshot's node-local physical-machine list. */
        public final int index;
        public final String state;
        public final Resources total;
        /** Excludes both VM allocations and unconsumed reservations. */
        public final Resources free;
        /** Native availableCapacities: includes unconsumed reservations. */
        public final Resources availableIncludingReservations;

        HostState(int index, String state, Resources total, Resources free, Resources available) {
            this.index = index;
            this.state = state;
            this.total = total;
            this.free = free;
            availableIncludingReservations = available;
        }
    }

    public static final class InstanceSpec {
        public final String name;
        public final Resources requested;

        InstanceSpec(String name, Resources requested) {
            this.name = name;
            this.requested = requested;
        }
    }

    public static final class ComputeInstanceState {
        /** Native AppVm ID, scoped by the containing application (or broker). */
        public final int id;
        public final String state;
        public final boolean busy;
        /** A running compute VM; service dependency readiness must be checked separately. */
        public final boolean ready;
        /** Absent when the VM has no current resource allocation. */
        public final Optional<Resources> allocated;
        public final OptionalInt hostIndex;
        /** Native compute observation, including its accounting timestamp, copied by value. */
        public final Optional<TaskWork> taskWork;

        ComputeInstanceState(int id, String state, boolean busy, boolean ready,
                Optional<Resources> allocated, OptionalInt hostIndex, Optional<TaskWork> taskWork) {
            this.id = id;
            this.state = state;
            this.busy = busy;
            this.ready = ready;
            this.allocated = allocated;
            this.hostIndex = hostIndex;
            this.taskWork = taskWork;
        }
    }

    public static final class TaskSpec {
        /** Per-batch maximum, NOT a node's queue limit. */
        public final long maxInputBytes;
        public final double fullBatchComputeWork;
        public final double computeWorkPerInputByte;

        TaskSpec(long maxInputBytes, double fullBatchComputeWork, double computeWorkPerInputByte) {
            this.maxInputBytes = maxInputBytes;
            this.fullBatchComputeWork = fullBatchComputeWork;
            this.computeWorkPerInputByte = computeWorkPerInputByte;
        }
    }

    public static final class ApplicationState {
        public final String applicationId;
        public final boolean acceptsDeviceData;
        public final Optional<InstanceSpec> instanceSpec;
        public final long queuedBytes;
        public final long runningTasks;
        public final long runningTaskInputBytes;
        public final long completedTasks;
        public final long completedTaskBytes;
        public final long incomingTransfers;
        public final List<ComputeInstanceState> computeInstances;
        public final TaskSpec taskSpec;
        public final long dispatchIntervalMs;
        /** Absent when the application is not subscribed. */
        public final OptionalLong nextDispatchAtMs;
        /**
         * Sum of last native checkpoints, NOT work extrapolated to observedAtMs.
         * Check each busy instance's taskWork/accountedAtMs before using it as current
         * demand. An idle application is known zero; any untracked busy task is unknown.
         */
        public final OptionalDouble remainingComputeWork;

        ApplicationState(String applicationId, boolean acceptsDeviceData,
                Optional<InstanceSpec> instanceSpec, long queuedBytes, long runningTasks,
                long runningTaskInputBytes, long completedTasks, long completedTaskBytes,
                long incomingTransfers, List<ComputeInstanceState> computeInstances,
                TaskSpec taskSpec, long dispatchIntervalMs, OptionalLong nextDispatchAtMs) {
            this.applicationId = applicationId;
            this.acceptsDeviceData = acceptsDeviceData;
            this.instanceSpec = instanceSpec;
            this.queuedBytes = queuedBytes;
            this.runningTasks = runningTasks;
            this.runningTaskInputBytes = runningTaskInputBytes;
            this.completedTasks = completedTasks;
            this.completedTaskBytes = completedTaskBytes;
            this.incomingTransfers = incomingTransfers;
            this.computeInstances = List.copyOf(computeInstances);
            this.taskSpec = taskSpec;
            this.dispatchIntervalMs = dispatchIntervalMs;
            this.nextDispatchAtMs = nextDispatchAtMs;
            double remaining = 0;
            boolean known = true;
            for (ComputeInstanceState vm : this.computeInstances) {
                if (vm.busy) {
                    known &= vm.taskWork.isPresent();
                    if (vm.taskWork.isPresent()) { remaining += vm.taskWork.get().remainingComputeWork; }
                }
            }
            remainingComputeWork = known && Double.isFinite(remaining)
                    ? OptionalDouble.of(remaining) : OptionalDouble.empty();
        }
    }
}
