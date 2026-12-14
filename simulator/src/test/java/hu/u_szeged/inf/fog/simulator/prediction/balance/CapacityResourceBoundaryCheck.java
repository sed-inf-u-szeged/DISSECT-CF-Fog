package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.AlterableResourceConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.ResourceConstraints;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.*;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalInt;
import java.util.OptionalLong;
import java.util.Set;

/** Runs without JUnit so the installer can test against the user's actual compiled runtime. */
public final class CapacityResourceBoundaryCheck {
    private static final long GIB = 1024L * 1024 * 1024;
    private static final long NOW = 960000;
    private static final String RUN = "resource-boundary-regression";
    private static final BalanceInput.Config CONFIG =
            new BalanceInput.Config(300000, 180000, 120000, 120000, 8, 10000);

    public static void main(String[] args) {
        runAll();
        System.out.println("RESOURCE_BOUNDARY_CHECK_PASS: 8 regression groups");
    }

    public static void runAll() {
        nativeExhaustionKeepsExistingCapacity();
        exhaustedHostDoesNotPreventUsingAnotherHost();
        exhaustedEmptyHostCannotCreateCapacity();
        exhaustedReservationsRemainCharged();
        releasingNativeResourcesRestoresPlacement();
        memoryAndPerHostLimitsRemainEnforced();
        missingForecastRetainsCapacity();
        malformedResourcesStillFail();
    }

    private static AlterableResourceConstraints hostTotal() {
        return new AlterableResourceConstraints(64, .001, 256000000000L);
    }
    private static AlterableResourceConstraints vmSpec() {
        return new AlterableResourceConstraints(8, .001, 16 * GIB);
    }
    private static AlterableResourceConstraints exhausted() {
        AlterableResourceConstraints free = hostTotal();
        for (int i = 0; i < 8; i++) { free.subtract(vmSpec()); }
        equal(0, free.getRequiredCPUs(), "native exhausted CPU count");
        equal(0, free.getRequiredProcessingPower(), "native clears the per-core rate");
        equal(0, free.getTotalProcessingPower(), "native exhausted processing");
        check(free.getRequiredMemory() > 0, "CPU exhaustion may leave memory available");
        return free;
    }
    private static Resources copy(ResourceConstraints r) {
        return new Resources(r.getRequiredCPUs(), r.getRequiredProcessingPower(),
                r.getTotalProcessingPower(), r.getRequiredMemory(), r.isRequiredProcessingIsMinimum());
    }
    private static HostState host(int index, Resources free, Resources available) {
        return new HostState(index, "RUNNING", copy(hostTotal()), free, available);
    }
    private static List<ComputeInstanceState> instances(int count) {
        List<ComputeInstanceState> result = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            result.add(new ComputeInstanceState(i, "RUNNING", false, true,
                    Optional.of(copy(vmSpec())), OptionalInt.of(0), Optional.empty()));
        }
        return result;
    }
    private static NodeDemandEstimator.Demand estimate(List<HostState> hosts, int count, long bytes,
            ForecastSnapshot forecast, BalanceInput.History history) {
        ApplicationState app = new ApplicationState("cloud-app", false,
                Optional.of(new InstanceSpec("cloud", copy(vmSpec()))), bytes, 0, 0, 0, 0, 0,
                instances(count), new TaskSpec(5120, 480, 480.0 / 5120), 60000, OptionalLong.of(NOW));
        NodeStateSnapshot node = new NodeStateSnapshot("cloud", NOW, Optional.empty(),
                new Coverage(CoverageKind.NOT_APPLICABLE, OptionalLong.empty()), hosts, List.of(app), Optional.empty());
        return NodeDemandEstimator.estimate(new BalanceInput(RUN, NOW, node, forecast, List.of(),
                new BalanceInput.Timing(OptionalLong.of(120000), Map.of(), Set.of()), history), CONFIG);
    }
    private static ForecastSnapshot forecast() {
        return ForecastSnapshot.queue(RUN, "cloud", "LR", "online-v1", "regression", NOW, NOW, NOW + 180000, 0);
    }
    private static NodeDemandEstimator.Demand estimate(List<HostState> hosts, int count, long bytes) {
        return estimate(hosts, count, bytes, forecast(), BalanceInput.History.unknown());
    }
    private static CapacityBalancePolicy.Plan plan(NodeDemandEstimator.Demand demand) {
        return CapacityBalancePolicy.plan(List.of(demand),
                new CapacityBalancePolicy.Budget(.256, 512 * GIB, 0, 0), 0);
    }

    private static void nativeExhaustionKeepsExistingCapacity() {
        Resources free = copy(exhausted());
        NodeDemandEstimator.Demand d = estimate(List.of(host(0, free, free)), 8, 91102);
        check(d.estimable, "a fully reserved host remains estimable");
        equal(8, d.requestedCapacity, "existing capacity retained with unknown shrink history");
        check(d.candidate(8).additions.isEmpty(), "no ninth VM on exhausted CPU");
        CapacityBalancePolicy.Plan p = plan(d);
        equal(8, p.nodes.get(0).allocatedTarget, "eight reserved VMs remain approved");
        near(.064, p.chargedProcessingPerMs, "existing VM compute charged");
        equal(128 * GIB, p.chargedMemoryBytes, "existing VM memory charged");
        check(p.commitmentsKnown && !p.existingBudgetExceeded, "known commitments within workflow budget");
        equal(0, p.proposedAdditionalProcessingPerMs, "no invented processing");
    }

    private static void exhaustedHostDoesNotPreventUsingAnotherHost() {
        Resources zero = copy(exhausted());
        Resources available = copy(vmSpec());
        NodeDemandEstimator.Demand d = estimate(List.of(host(0, zero, zero), host(1, available, available)), 0, 5120);
        check(d.estimable, "other hosts remain usable");
        equal(1, d.requestedCapacity, "one VM fits the second host");
        equal(1, d.candidate(1).additions.get(0).hostIndex, "placement chooses non-exhausted host");
        equal(1, plan(d).nodes.get(0).additionalReservations.size(), "one real placement proposed");
    }

    private static void exhaustedEmptyHostCannotCreateCapacity() {
        for (Resources free : List.of(copy(exhausted()), new Resources(0, 0, 0, 0, false),
                new Resources(0, .001, 0, 16 * GIB, false))) {
            NodeDemandEstimator.Demand d = estimate(List.of(host(0, free, free)), 0, 5120);
            check(d.estimable, "zero CPU is a capacity limit, not invalid input");
            equal(0, d.requestedCapacity, "no slot can be added");
            check(Double.isInfinite(d.candidate(0).currentClearanceMs), "unserved backlog stays unserved");
            check(d.reasons.contains(NodeDemandEstimator.Reason.HOST_LIMIT), "host limit remains visible");
            equal(0, plan(d).proposedAdditionalProcessingPerMs, "no new processing");
        }
    }

    private static void exhaustedReservationsRemainCharged() {
        Resources free = copy(exhausted());
        NodeDemandEstimator.Demand d = estimate(List.of(host(0, free, copy(hostTotal()))), 0, 5120);
        CapacityBalancePolicy.Plan p = plan(d);
        near(.064, p.chargedProcessingPerMs, "unconsumed native reservations charged");
        equal(128 * GIB, p.chargedMemoryBytes, "reservation memory charged once");
        equal(0, p.nodes.get(0).allocatedTarget, "no duplicate unconsumed reservation");
        check(p.nodes.get(0).reasons.contains(CapacityBalancePolicy.Reason.UNATTRIBUTED_PHYSICAL_RESERVATION),
                "pending attribution remains visible");
    }

    private static void releasingNativeResourcesRestoresPlacement() {
        AlterableResourceConstraints nativeFree = exhausted();
        for (int i = 0; i < 64; i++) {
            nativeFree.singleAdd(vmSpec());
            Resources free = copy(nativeFree);
            NodeDemandEstimator.Demand d = estimate(List.of(host(0, free, free)), 7, 91102);
            equal(1, d.candidate(8).additions.size(), "one released VM slot can be reused");
            equal(8, nativeFree.getRequiredCPUs(), "planning does not mutate native free resources");
            nativeFree.subtract(vmSpec());
            NodeDemandEstimator.validResources(copy(nativeFree), true);
        }
    }

    private static void memoryAndPerHostLimitsRemainEnforced() {
        for (Resources free : List.of(new Resources(64, .001, .064, 0, false),
                new Resources(64, .001, .064, 16 * GIB - 1, false),
                new Resources(1, .001, .001, 32 * GIB, false))) {
            NodeDemandEstimator.Demand d = estimate(List.of(host(0, free, free)), 0, 5120);
            equal(0, d.requestedCapacity, "insufficient per-host resources still prevent allocation");
        }
        Resources free = copy(vmSpec());
        NodeDemandEstimator.Demand d = estimate(List.of(host(0, free, free)), 0, 5120);
        CapacityBalancePolicy.Plan p = CapacityBalancePolicy.plan(List.of(d),
                new CapacityBalancePolicy.Budget(0, 0, 0, 0), 0);
        equal(0, p.nodes.get(0).allocatedTarget, "zero global budget still prevents allocation");
    }

    private static void missingForecastRetainsCapacity() {
        Resources free = copy(exhausted());
        ForecastSnapshot missing = ForecastSnapshot.unavailable(ForecastSnapshot.Kind.QUEUED_BYTES,
                RUN, "cloud", ForecastSnapshot.Status.WARMING_UP, OptionalLong.of(NOW));
        BalanceInput.History old = new BalanceInput.History(OptionalLong.of(0), OptionalLong.of(0), OptionalLong.empty());
        NodeDemandEstimator.Demand d = estimate(List.of(host(0, free, free)), 8, 0, missing, old);
        equal(8, d.requestedCapacity, "missing forecast is not zero demand");
        check(d.forecastQueueComputeWork.isEmpty(), "no forecast bytes fabricated");
        equal(8, plan(d).nodes.get(0).allocatedTarget, "fallback still preserves capacity");
    }

    private static void malformedResourcesStillFail() {
        Resources zero = new Resources(0, 0, 0, 1024, false);
        reject(zero, false);  // VM specs/allocations/host totals require positive processing.
        List<Resources> invalid = List.of(
                new Resources(1, 0, 0, 1024, false),
                new Resources(0, 0, 1, 1024, false),
                new Resources(-1, .001, -.001, 1024, false),
                new Resources(0, -1, 0, 1024, false),
                new Resources(0, 0, 0, -1, false),
                new Resources(Double.NaN, .001, 0, 1024, false),
                new Resources(Double.POSITIVE_INFINITY, .001, 0, 1024, false),
                new Resources(0, Double.NaN, 0, 1024, false),
                new Resources(0, Double.POSITIVE_INFINITY, 0, 1024, false),
                new Resources(0, 0, Double.NaN, 1024, false),
                new Resources(0, 0, Double.POSITIVE_INFINITY, 1024, false),
                new Resources(0, 0, -.001, 1024, false));
        for (Resources r : invalid) { reject(r, true); reject(r, false); }
        NodeDemandEstimator.validResources(copy(vmSpec()), false);
        NodeDemandEstimator.validResources(copy(hostTotal()), false);
    }
    private static void reject(Resources r, boolean allowZero) {
        try { NodeDemandEstimator.validResources(r, allowZero); }
        catch (IllegalArgumentException expected) { return; }
        throw new AssertionError("Malformed resources were accepted; allowZero=" + allowZero);
    }
    private static void equal(long expected, long actual, String message) {
        if (expected != actual) { throw new AssertionError(message + ": expected=" + expected + ", actual=" + actual); }
    }
    private static void equal(double expected, double actual, String message) {
        if (Double.compare(expected, actual) != 0) {
            throw new AssertionError(message + ": expected=" + expected + ", actual=" + actual);
        }
    }
    private static void near(double expected, double actual, String message) {
        check(Math.abs(expected - actual) <= Math.ulp(expected) * 16, message + ": " + actual);
    }
    private static void check(boolean valid, String message) {
        if (!valid) { throw new AssertionError(message); }
    }
}
