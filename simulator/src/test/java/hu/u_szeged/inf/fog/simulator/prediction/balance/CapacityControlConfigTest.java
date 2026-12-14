package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static org.junit.jupiter.api.Assertions.*;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class CapacityControlConfigTest {
    @TempDir Path temp;
    private static final String VALID = "processing_budget_per_ms=0.004\nmemory_budget_bytes=8589934592\n"
            + "clearance_target_ms=300000\nforecast_horizon_ms=60000\nscale_down_hold_ms=120000\n"
            + "cooldown_ms=120000\nmax_instances_per_node=8\nmax_task_batches=10000\n"
            + "startup_delay_ms=120000\ndrain_grace_ms=60000\nboundary_margin_meters=1\n";
    private CapacityControlConfig load(String text) throws Exception {
        Path file = temp.resolve("control.properties"); Files.writeString(file, text); return CapacityControlConfig.load(file);
    }
    @Test void explicitSettingsPreserveNativeUnits() throws Exception {
        var c = load(VALID); assertEquals(.004, c.budget.processingPerMs); assertEquals(8589934592L, c.budget.memoryBytes);
        assertEquals(120000, c.startupDelayMs); assertEquals(60000, c.demand.forecastHorizonMs);
    }
    @Test void missingBudgetIsNotSilentlyDefaulted() { assertThrows(IllegalArgumentException.class,
            () -> load(VALID.replace("processing_budget_per_ms=0.004\n", ""))); }
    @Test void unknownSettingIsNotSilentlyIgnored() { assertThrows(IllegalArgumentException.class, () -> load(VALID + "energy=true\n")); }
    @Test void nonFiniteBudgetRejected() { assertThrows(IllegalArgumentException.class, () -> load(VALID.replace("0.004", "NaN"))); }
    @Test void negativeDrainRejected() { assertThrows(IllegalArgumentException.class,
            () -> load(VALID.replace("drain_grace_ms=60000", "drain_grace_ms=-1"))); }
    @Test void negativeBootEstimateRejected() { assertThrows(IllegalArgumentException.class,
            () -> load(VALID.replace("startup_delay_ms=120000", "startup_delay_ms=-1"))); }
    @Test void integerOverflowRejected() { assertThrows(ArithmeticException.class,
            () -> load(VALID.replace("max_instances_per_node=8", "max_instances_per_node=3000000000"))); }

    @Test void legacySettingsKeepReclamationDisabled() throws Exception {
        assertEquals(0, load(VALID).demand.idleReclaimAfterMs);
    }
    @Test void explicitReclamationSettingsAreLoaded() throws Exception {
        var c=load(VALID+"idle_reclaim_after_ms=300000\nstarvation_wait_ms=120000\n");
        assertEquals(300000,c.demand.idleReclaimAfterMs);assertEquals(120000,c.demand.starvationWaitMs);
    }
    @Test void negativeReclamationDelayRejected() {
        assertThrows(IllegalArgumentException.class,()->load(VALID+"idle_reclaim_after_ms=-1\nstarvation_wait_ms=0\n"));
    }
    @Test void negativeStarvationWaitRejected() {
        assertThrows(IllegalArgumentException.class,()->load(VALID+"idle_reclaim_after_ms=300000\nstarvation_wait_ms=-1\n"));
    }
    @Test void incompleteReclamationSettingsRejected() {
        assertThrows(IllegalArgumentException.class,()->load(VALID+"idle_reclaim_after_ms=300000\n"));
    }
}
