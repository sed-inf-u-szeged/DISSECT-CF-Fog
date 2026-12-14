package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static org.junit.jupiter.api.Assertions.*;
import hu.mta.sztaki.lpds.cloud.simulator.DeferredEvent;
import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class CapacitySimulationLoopTest {
    @BeforeEach void reset() { Timed.resetTimed(); }
    @AfterEach void cleanup() { Timed.resetTimed(); }
    private void at(long time, Runnable action) { new DeferredEvent(time) { @Override protected void eventAction() { action.run(); } }; }
    @Test void samplesAfterNativeEventsAndControlsAfterSampling() throws Exception {
        List<String> order = new ArrayList<>();
        at(10, () -> { order.add("event"); at(0, () -> order.add("same-time")); }); at(11, () -> order.add("future"));
        CapacitySimulationLoop.simulate(10, 10, 20, (i,t) -> order.add("sample-" + t), e -> order.add("control-" + Timed.getFireCount()));
        assertEquals(List.of("sample-0", "control-0", "event", "same-time", "sample-10", "control-11", "future"), order);
    }
    @Test void afterSamplingOnlyControlContinues() throws Exception {
        at(31, () -> { }); List<Long> samples = new ArrayList<>(); List<Boolean> ended = new ArrayList<>();
        CapacitySimulationLoop.simulate(10, 10, 40, (i,t) -> samples.add(t), ended::add);
        assertEquals(List.of(0L, 10L), samples); assertEquals(List.of(false, false, true, true), ended);
        assertEquals(-1, Timed.getNextFire());
    }
    @Test void noArtificialEventsKeepAnEmptySimulationAlive() throws Exception {
        assertEquals(0, CapacitySimulationLoop.simulate(10, 20, 40, (i,t) -> fail(), e -> fail())); assertEquals(0, Timed.getFireCount());
    }
    @Test void failureStopsBeforeFutureEvents() {
        boolean[] future = {false}; at(100, () -> future[0] = true);
        assertThrows(IllegalStateException.class, () -> CapacitySimulationLoop.simulate(10, 20, 200,
                (i,t) -> { }, e -> { throw new IllegalStateException("native failure"); })); assertFalse(future[0]);
    }
    @Test void timeLimitDoesNotConsumeWorkBeyondLimit() throws Exception {
        boolean[] future = {false}; at(100, () -> future[0] = true);
        CapacitySimulationLoop.simulate(10, 20, 40, (i,t) -> { }, e -> { });
        assertFalse(future[0]); assertEquals(100, Timed.getNextFire());
    }
}
