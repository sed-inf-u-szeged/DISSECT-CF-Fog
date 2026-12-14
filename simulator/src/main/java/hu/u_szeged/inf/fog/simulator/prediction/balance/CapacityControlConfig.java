package hu.u_szeged.inf.fog.simulator.prediction.balance;

import java.io.IOException;
import java.io.Reader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Properties;
import java.util.Set;
import java.util.HashSet;

/** Explicit backend opt-in settings. No environment variable or UI implicitly enables control. */
public final class CapacityControlConfig {
    public final CapacityBalancePolicy.Budget budget;
    public final BalanceInput.Config demand;
    public final long startupDelayMs, drainGraceMs;
    public final double boundaryMarginMeters;

    public CapacityControlConfig(double processingBudget, long memoryBudget, BalanceInput.Config demand,
            long startupDelayMs, long drainGraceMs, double boundaryMarginMeters) {
        budget = new CapacityBalancePolicy.Budget(processingBudget, memoryBudget, 0, 0);
        if (demand == null || startupDelayMs < 0 || drainGraceMs < 0
                || !Double.isFinite(boundaryMarginMeters) || boundaryMarginMeters < 0) {
            throw new IllegalArgumentException("Invalid controlled-run settings");
        }
        this.demand = demand; this.startupDelayMs = startupDelayMs; this.drainGraceMs = drainGraceMs;
        this.boundaryMarginMeters = boundaryMarginMeters;
    }

    public static CapacityControlConfig load(Path file) throws IOException {
        Properties p = new Properties();
        try (Reader reader = Files.newBufferedReader(file)) { p.load(reader); }
        Set<String> keys = Set.of("processing_budget_per_ms", "memory_budget_bytes", "clearance_target_ms",
                "forecast_horizon_ms", "scale_down_hold_ms", "cooldown_ms", "max_instances_per_node",
                "max_task_batches", "startup_delay_ms", "drain_grace_ms", "boundary_margin_meters");
        Set<String> allowed = new HashSet<>(keys);
        allowed.addAll(Set.of("idle_reclaim_after_ms", "starvation_wait_ms"));
        if (!p.stringPropertyNames().containsAll(keys) || !allowed.containsAll(p.stringPropertyNames())) {
            throw new IllegalArgumentException("Missing or unknown capacity configuration setting");
        }
        if (p.containsKey("idle_reclaim_after_ms") != p.containsKey("starvation_wait_ms")) {
            throw new IllegalArgumentException("Both reclamation timing settings are required together");
        }
        return new CapacityControlConfig(Double.parseDouble(p.getProperty("processing_budget_per_ms")),
                number(p, "memory_budget_bytes"), new BalanceInput.Config(number(p, "clearance_target_ms"),
                number(p, "forecast_horizon_ms"), number(p, "scale_down_hold_ms"), number(p, "cooldown_ms"),
                Math.toIntExact(number(p, "max_instances_per_node")), Math.toIntExact(number(p, "max_task_batches")),
                Long.parseLong(p.getProperty("idle_reclaim_after_ms", "0")),
                Long.parseLong(p.getProperty("starvation_wait_ms", "0"))),
                number(p, "startup_delay_ms"), number(p, "drain_grace_ms"), Double.parseDouble(p.getProperty("boundary_margin_meters")));
    }

    private static long number(Properties p, String key) { return Long.parseLong(p.getProperty(key)); }
}
