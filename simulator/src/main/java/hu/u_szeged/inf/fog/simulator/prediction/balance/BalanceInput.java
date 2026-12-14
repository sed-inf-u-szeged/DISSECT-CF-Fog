package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.OptionalLong;
import java.util.Set;

/** Values for pure planning. A caller must collect all nodes from the same run/event boundary. */
public final class BalanceInput {
    public final String runId;
    public final long decisionMs;
    public final NodeStateSnapshot node;
    public final ForecastSnapshot workload;
    public final List<MobilityForecastAdapter.Result> mobility;
    public final Timing timing;
    public final History history;

    public BalanceInput(String runId, long decisionMs, NodeStateSnapshot node,
            ForecastSnapshot workload, List<MobilityForecastAdapter.Result> mobility,
            Timing timing, History history) {
        require(runId != null && !runId.isBlank() && decisionMs >= 0, "Invalid run/time");
        this.runId = runId;
        this.decisionMs = decisionMs;
        this.node = Objects.requireNonNull(node);
        this.workload = Objects.requireNonNull(workload);
        this.mobility = List.copyOf(mobility);
        this.timing = Objects.requireNonNull(timing);
        this.history = Objects.requireNonNull(history);
        for (OptionalLong time : List.of(history.lowDemandSinceMs, history.lastCapacityChangeMs,
                history.unmetSinceMs, history.observedIdleSinceMs, history.queueWithoutCapacitySinceMs)) {
            require(time.isEmpty() || time.getAsLong() <= decisionMs, "History is after decision time");
        }
    }

    /** Policy choices, never hardware facts. Bounds make plan computation finite. */
    public static final class Config {
        public final long clearanceTargetMs;
        public final long forecastHorizonMs;
        public final long scaleDownHoldMs;
        public final long cooldownMs;
        public final int maxInstancesPerNode;
        public final int maxTaskBatches;
        /** Under shared-budget pressure only; zero disables idle reclamation. */
        public final long idleReclaimAfterMs, starvationWaitMs;

        public Config(long clearanceTargetMs, long forecastHorizonMs, long scaleDownHoldMs,
                long cooldownMs, int maxInstancesPerNode, int maxTaskBatches) {
            this(clearanceTargetMs, forecastHorizonMs, scaleDownHoldMs, cooldownMs,
                    maxInstancesPerNode, maxTaskBatches, 0, 0);
        }

        public Config(long clearanceTargetMs, long forecastHorizonMs, long scaleDownHoldMs,
                long cooldownMs, int maxInstancesPerNode, int maxTaskBatches,
                long idleReclaimAfterMs, long starvationWaitMs) {
            require(idleReclaimAfterMs >= 0 && starvationWaitMs >= 0, "Negative reclamation timing");
            this.idleReclaimAfterMs = idleReclaimAfterMs;
            this.starvationWaitMs = starvationWaitMs;
            require(clearanceTargetMs > 0 && forecastHorizonMs > 0 && scaleDownHoldMs >= 0
                    && cooldownMs >= 0 && maxInstancesPerNode > 0 && maxInstancesPerNode <= 256
                    && maxTaskBatches > 0 && maxTaskBatches <= 100000, "Invalid planning configuration");
            this.clearanceTargetMs = clearanceTargetMs;
            this.forecastHorizonMs = forecastHorizonMs;
            this.scaleDownHoldMs = scaleDownHoldMs;
            this.cooldownMs = cooldownMs;
            this.maxInstancesPerNode = maxInstancesPerNode;
            this.maxTaskBatches = maxTaskBatches;
        }
    }

    /**
     * Explicit estimates supplied by the future executor, NOT inferred observations.
     * New-instance delay includes all startup/transfer delays on an already running host.
     * Missing timing prevents plans relying on that capacity. No PM wakeup is planned.
     */
    public static final class Timing {
        public final OptionalLong newInstanceDelayMs;
        public final Map<Integer, Long> startingReadyAtMs;
        public final Set<Integer> drainingInstanceIds;

        public Timing(OptionalLong newInstanceDelayMs, Map<Integer, Long> startingReadyAtMs,
                Set<Integer> drainingInstanceIds) {
            this.newInstanceDelayMs = Objects.requireNonNull(newInstanceDelayMs);
            require(newInstanceDelayMs.isEmpty() || newInstanceDelayMs.getAsLong() >= 0,
                    "Negative startup estimate");
            this.startingReadyAtMs = Map.copyOf(startingReadyAtMs);
            this.drainingInstanceIds = Set.copyOf(drainingInstanceIds);
            this.startingReadyAtMs.forEach((id, at) -> require(at >= 0, "Negative ready estimate"));
        }
    }

    /** Maintained from observed prior decisions by the caller; a missing history never grants shrink permission. */
    public static final class History {
        public final OptionalLong lowDemandSinceMs;
        public final OptionalLong lastCapacityChangeMs;
        public final OptionalLong unmetSinceMs;
        public final OptionalLong observedIdleSinceMs;
        public final OptionalLong queueWithoutCapacitySinceMs;

        public History(OptionalLong lowDemandSinceMs, OptionalLong lastCapacityChangeMs,
                OptionalLong unmetSinceMs) {
            this(lowDemandSinceMs, lastCapacityChangeMs, unmetSinceMs, OptionalLong.empty(), OptionalLong.empty());
        }

        public History(OptionalLong lowDemandSinceMs, OptionalLong lastCapacityChangeMs,
                OptionalLong unmetSinceMs, OptionalLong observedIdleSinceMs, OptionalLong queueWithoutCapacitySinceMs) {
            this.observedIdleSinceMs = time(observedIdleSinceMs);
            this.queueWithoutCapacitySinceMs = time(queueWithoutCapacitySinceMs);
            this.lowDemandSinceMs = time(lowDemandSinceMs);
            this.lastCapacityChangeMs = time(lastCapacityChangeMs);
            this.unmetSinceMs = time(unmetSinceMs);
        }

        public static History unknown() {
            return new History(OptionalLong.empty(), OptionalLong.empty(), OptionalLong.empty());
        }

        private static OptionalLong time(OptionalLong value) {
            Objects.requireNonNull(value);
            require(value.isEmpty() || value.getAsLong() >= 0, "Negative history time");
            return value;
        }
    }

    static void require(boolean condition, String message) {
        if (!condition) { throw new IllegalArgumentException(message); }
    }
}
