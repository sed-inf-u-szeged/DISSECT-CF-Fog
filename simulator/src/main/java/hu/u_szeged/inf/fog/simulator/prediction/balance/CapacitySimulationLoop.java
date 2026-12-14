package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.u_szeged.inf.fog.simulator.prediction.FixedIntervalSampler;
import java.io.IOException;
import java.util.Objects;

/** Controlled counterpart of the read-only sampler; sampling timestamps retain its phase. */
public final class CapacitySimulationLoop {
    private CapacitySimulationLoop() { }
    @FunctionalInterface public interface ControlStep { void step(boolean samplingEnded) throws IOException; }

    public static long simulate(long interval, long sampleUntil, long limit,
            FixedIntervalSampler.SampleWriter writer, ControlStep control) throws IOException {
        Objects.requireNonNull(writer); Objects.requireNonNull(control);
        if (interval <= 0 || sampleUntil < 0 || limit < sampleUntil || limit == Long.MAX_VALUE || Timed.getFireCount() != 0) {
            throw new IllegalArgumentException("Expected bounded fresh controlled simulation");
        }
        long count = 0;
        for (long time = 0; time <= limit && Timed.getNextFire() != -1;) {
            Timed.simulateUntil(time);
            if (Timed.getFireCount() == time && Timed.getNextFire() == time) { Timed.fire(); }
            if (Timed.getFireCount() < time) { break; }
            if (time <= sampleUntil) { writer.sample(count++, time); }
            // The native clock can be boundary+1 after Timed.fire. Plans use the REAL
            // clock and never label a post-event mutation as the preceding sample.
            control.step(time > sampleUntil);
            if (limit - time < interval) { break; }
            time += interval;
        }
        Timed.simulateUntil(limit);
        return count;
    }
}
