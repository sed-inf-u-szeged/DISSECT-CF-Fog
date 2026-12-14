package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.*;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalInt;
import java.util.OptionalLong;
import java.util.Set;

final class BalanceFixtures {
    static final long NOW = 600000;
    static final String RUN = "balance-test";
    static final BalanceInput.Config CONFIG = config(400, 8);
    private BalanceFixtures() { }

    static BalanceInput.Config config(long target, int cap) {
        return new BalanceInput.Config(target, 60000, 1000, 1000, cap, 10000);
    }
    static Resources resources(double rate, long memory) { return new Resources(rate, 1, rate, memory, false); }
    static ComputeInstanceState ready(int id) {
        return new ComputeInstanceState(id, "RUNNING", false, true,
                Optional.of(resources(1, 100)), OptionalInt.of(0), Optional.empty());
    }
    static ComputeInstanceState starting(int id) {
        return new ComputeInstanceState(id, "STARTUP", false, false,
                Optional.of(resources(1, 100)), OptionalInt.of(0), Optional.empty());
    }
    static HostState host(int index, String state, double totalRate, double freeRate, long freeMemory) {
        return new HostState(index, state, resources(totalRate, (long) totalRate * 100),
                resources(freeRate, freeMemory), resources(freeRate, freeMemory));
    }
    static ApplicationState app(String node, long bytes, List<ComputeInstanceState> instances) {
        return new ApplicationState(node + "-app", true,
                Optional.of(new InstanceSpec("unit", resources(1, 100))), bytes,
                instances.stream().filter(v -> v.busy).count(), 0, 0, 0, 0, instances,
                new TaskSpec(10, 100, 10), 100, OptionalLong.of(NOW));
    }
    static NodeStateSnapshot node(String name, long bytes, int readyCount) {
        List<ComputeInstanceState> instances = new ArrayList<>();
        for (int i = 0; i < readyCount; i++) { instances.add(ready(i)); }
        return node(name, app(name, bytes, instances),
                List.of(host(0, "RUNNING", 10, 9.9 - readyCount, 990 - readyCount * 100)));
    }
    static NodeStateSnapshot node(String name, ApplicationState app, List<HostState> hosts) {
        return new NodeStateSnapshot(name, NOW, Optional.of(new Position(0, 0)),
                new Coverage(CoverageKind.FINITE, OptionalLong.of(1000)), hosts, List.of(app),
                Optional.of(new ComputeInstanceState(99, "RUNNING", false, true,
                    Optional.of(resources(.1, 10)), OptionalInt.of(0), Optional.empty())));
    }
    static ForecastSnapshot queue(String node, double bytes) {
        return ForecastSnapshot.queue(RUN, node, "ARIMA", "online-v1", "native",
                NOW - 60000, NOW, NOW + 1000, bytes);
    }
    static BalanceInput.History oldHistory() {
        return new BalanceInput.History(OptionalLong.of(0), OptionalLong.of(0), OptionalLong.of(0));
    }
    static BalanceInput input(NodeStateSnapshot node, ForecastSnapshot forecast, long startupMs) {
        return input(node, forecast, List.of(), new BalanceInput.Timing(OptionalLong.of(startupMs), Map.of(), Set.of()),
                oldHistory());
    }
    static BalanceInput input(NodeStateSnapshot node, ForecastSnapshot forecast,
            List<MobilityForecastAdapter.Result> mobility, BalanceInput.Timing timing, BalanceInput.History history) {
        return new BalanceInput(RUN, NOW, node, forecast, mobility, timing, history);
    }
    static NodeDemandEstimator.Demand demand(String node, long bytes, int ready) {
        return NodeDemandEstimator.estimate(input(node(node, bytes, ready), queue(node, 0), 0), CONFIG);
    }
    static MobilityForecastAdapter.Result arrival(NodeStateSnapshot node, String device) {
        ForecastSnapshot position = ForecastSnapshot.position(RUN, device, "ConstantVelocity", "baseline-v1", "native",
                NOW, NOW + 1000, new ForecastSnapshot.Point(0, .02), new ForecastSnapshot.Point(0, 0));
        return MobilityForecastAdapter.read(position, RUN, device, NOW, 60000,
                Optional.of(new MobilityForecastAdapter.ConnectionObservation(RUN, device, NOW, Optional.empty())),
                List.of(new MobilityForecastAdapter.Service(node, node.nodeId + "-app")), 1);
    }
}
