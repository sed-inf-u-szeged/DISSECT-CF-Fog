package hu.u_szeged.inf.fog.simulator.prediction;

import static org.junit.jupiter.api.Assertions.*;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Kind;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Point;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Status;
import hu.u_szeged.inf.fog.simulator.prediction.balance.WorkloadForecastAdapter;
import java.util.OptionalLong;
import org.junit.jupiter.api.Test;

class ForecastSnapshotTest {
    @Test void zeroQueueIsAvailableButEveryMissingStateHasNoValue() {
        ForecastSnapshot zero = ForecastSnapshot.queue("run", "west", "LR", "online-v1", "LR", 0, 0, 60000, 0);
        assertEquals(0, zero.at("run", "west", 0, 60000).prediction.orElseThrow().queuedBytes.orElseThrow());
        for (Status status : Status.values()) {
            if (status == Status.AVAILABLE) { continue; }
            ForecastSnapshot absent = ForecastSnapshot.unavailable(Kind.QUEUED_BYTES, "run", "west", status, OptionalLong.empty());
            assertEquals(status, absent.at("run", "west", 0, 60000).status);
            assertTrue(absent.prediction.isEmpty());
        }
    }

    @Test void timeGuardsDoNotRebaseAsynchronousDeviceTargets() {
        ForecastSnapshot snapshot = ForecastSnapshot.position("run", "2", "HoldPosition", "", "hold",
                35500, 95500, new Point(47, 19), new Point(47, 19));
        assertEquals(Status.AFTER_CUTOFF, snapshot.at("run", "2", 35000, 60000).status);
        assertEquals(Status.OUTSIDE_HORIZON, snapshot.at("run", "2", 35500, 59999).status);
        assertEquals(95500, snapshot.at("run", "2", 60000, 60000).prediction.orElseThrow().targetMs);
        assertEquals(Status.EXPIRED, snapshot.at("run", "2", 95500, 60000).status);
        assertEquals(Status.EXPIRED, snapshot.at("run", "2", 100000, 60000).status);
        assertEquals(Status.AVAILABLE, snapshot.status); // validation does not mutate the source
    }

    @Test void anOldVectorOriginCanStillSupplyTheCurrentMinuteTarget() {
        ForecastSnapshot input = ForecastSnapshot.queue("run", "west", "LSTM", "v0001", "LSTM-v0001",
                191 * 60000L, 220 * 60000L, 221 * 60000L, 12.5);
        ForecastSnapshot selected = WorkloadForecastAdapter.read(input, "run", "west", 220 * 60000L + 35000, 60000);
        assertEquals(Status.AVAILABLE, selected.status);
        assertEquals(191 * 60000L, selected.prediction.orElseThrow().publishedAtMs);
        assertEquals(220 * 60000L, selected.prediction.orElseThrow().selectedAtMs);
        assertEquals(221 * 60000L, selected.prediction.orElseThrow().targetMs);
        assertEquals(12.5, selected.prediction.orElseThrow().queuedBytes.orElseThrow());
        assertEquals(Status.AFTER_CUTOFF, input.at("run", "west", 219 * 60000L, 60000).status);
    }

    @Test void identityAndKindMismatchCannotLeakAnAvailableValue() {
        ForecastSnapshot input = ForecastSnapshot.position("run", "2", "LSTM", "v0002", "lstm", 0, 60000,
                new Point(0, 0), new Point(0, 1));
        assertEquals(Status.IDENTITY_MISMATCH, input.at("other-run", "2", 0, 60000).status);
        assertTrue(input.at("run", "1", 0, 60000).prediction.isEmpty());
        assertThrows(IllegalArgumentException.class, () -> WorkloadForecastAdapter.read(input, "run", "2", 0, 60000));
    }

    @Test void invalidNumbersAndNonCausalTimesAreRejected() {
        for (double value : new double[] {-1, Double.NaN, Double.POSITIVE_INFINITY}) {
            assertThrows(IllegalArgumentException.class, () -> ForecastSnapshot.queue("r", "n", "LR", "v", "LR", 0, 0, 1, value));
        }
        assertThrows(IllegalArgumentException.class, () -> new Point(91, 0));
        assertThrows(IllegalArgumentException.class, () -> new Point(0, Double.NaN));
        assertThrows(IllegalArgumentException.class, () -> ForecastSnapshot.queue("r", "n", "LR", "v", "LR", 2, 1, 3, 0));
        assertThrows(IllegalArgumentException.class, () -> ForecastSnapshot.queue("r", "n", "LR", "v", "LR", 0, 1, 1, 0));
        assertThrows(IllegalArgumentException.class, () -> ForecastSnapshot.unavailable(Kind.POSITION, "r", "d", Status.AVAILABLE, OptionalLong.empty()));
    }

    @Test void horizonValidationDoesNotOverflowAtLargeSimulationTimes() {
        ForecastSnapshot input = ForecastSnapshot.queue("r", "n", "LR", "v", "LR", 0, 0, Long.MAX_VALUE, 1);
        assertEquals(Status.AVAILABLE, input.at("r", "n", Long.MAX_VALUE - 10, Long.MAX_VALUE).status);
        assertThrows(IllegalArgumentException.class, () -> input.at("r", "n", -1, 1));
        assertThrows(IllegalArgumentException.class, () -> input.at("r", "n", 0, 0));
    }
}
