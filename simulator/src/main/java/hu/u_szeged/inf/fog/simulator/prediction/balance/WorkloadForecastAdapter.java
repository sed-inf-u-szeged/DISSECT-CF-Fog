package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.NodeLoadLearning;
import java.util.Objects;

/** Read the selected next-target queue forecast without replacing the UI listener. */
public final class WorkloadForecastAdapter {
    private WorkloadForecastAdapter() { }

    public static ForecastSnapshot read(NodeLoadLearning source, String runId, String nodeId,
            long decisionMs, long horizonMs) {
        return read(Objects.requireNonNull(source).selectedForecast(nodeId), runId, nodeId, decisionMs, horizonMs);
    }

    public static ForecastSnapshot read(ForecastSnapshot snapshot, String runId, String nodeId,
            long decisionMs, long horizonMs) {
        if (snapshot.kind != ForecastSnapshot.Kind.QUEUED_BYTES) {
            throw new IllegalArgumentException("Expected a queue forecast");
        }
        // Do not re-date the minute-grid target, re-select a model, extrapolate its
        // tail, or add device counts to bytes already predicted by the load model.
        return snapshot.at(runId, nodeId, decisionMs, horizonMs);
    }
}
