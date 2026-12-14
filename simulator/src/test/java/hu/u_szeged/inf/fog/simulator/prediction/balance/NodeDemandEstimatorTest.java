package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static hu.u_szeged.inf.fog.simulator.prediction.balance.BalanceFixtures.*;
import static org.junit.jupiter.api.Assertions.*;

import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Demand;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Reason;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.*;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalInt;
import java.util.OptionalLong;
import java.util.Set;
import org.junit.jupiter.api.Test;

class NodeDemandEstimatorTest {
    @Test void batchesRespectDispatchAndChooseSmallestSatisfyingCapacity() {
        Demand d = demand("A", 40, 1);
        assertTrue(d.estimable);
        assertEquals(400, d.currentComputeWork.getAsDouble());
        assertEquals(700, d.candidate(1).currentClearanceMs);
        assertEquals(400, d.candidate(2).currentClearanceMs);
        assertEquals(2, d.requestedCapacity);
    }

    @Test void forecastQueueIsSeparateFromCurrentQueue() {
        NodeStateSnapshot n = node("A", 20, 1);
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 20), 0), config(1000, 8));
        assertEquals(200, d.currentComputeWork.getAsDouble());
        assertEquals(200, d.forecastQueueComputeWork.getAsDouble());
        assertEquals(300, d.candidate(1).currentClearanceMs);
        assertEquals(300, d.candidate(1).forecastClearanceMs.getAsDouble());
        assertEquals(.3, d.candidate(1).pressure);
    }

    @Test void startupCannotBecomeInstantCapacityAtForecastTarget() {
        Demand d = NodeDemandEstimator.estimate(input(node("A", 0, 0), queue("A", 10), 2000), CONFIG);
        assertEquals(1200, d.candidate(1).forecastClearanceMs.getAsDouble());
        assertEquals(1, d.requestedCapacity);
        assertTrue(d.reasons.contains(Reason.STARTUP_AFTER_FORECAST));
        assertTrue(d.reasons.contains(Reason.NO_PARALLEL_GAIN));
    }

    @Test void extraInstancesDoNotSplitOneQueuedBatch() {
        Demand d = NodeDemandEstimator.estimate(input(node("A", 10, 0), queue("A", 0), 1000), config(1, 8));
        assertEquals(1, d.requestedCapacity);
        assertEquals(d.candidate(1).pressure, d.candidate(8).pressure);
        assertTrue(d.reasons.contains(Reason.NO_PARALLEL_GAIN));
    }

    @Test void partialBatchUsesProportionalNativeWork() {
        Demand d = NodeDemandEstimator.estimate(input(node("A", 5, 1), queue("A", 0), 0), CONFIG);
        assertEquals(50, d.currentComputeWork.getAsDouble());
        assertEquals(50, d.candidate(1).currentClearanceMs);
    }

    @Test void positiveTaskFinishingOnTickWaitsForFollowingDispatch() {
        Demand d = NodeDemandEstimator.estimate(input(node("A", 20, 1), queue("A", 0), 0), CONFIG);
        assertEquals(300, d.candidate(1).currentClearanceMs);
    }

    @Test void zeroWorkReusesInstanceSynchronouslyAtOneTick() {
        NodeStateSnapshot base = node("A", 40, 1);
        ApplicationState a = base.applications.get(0);
        ApplicationState zero = new ApplicationState(a.applicationId, true, a.instanceSpec, 40, 0, 0, 0, 0, 0,
                a.computeInstances, new TaskSpec(10, 0, 0), 100, OptionalLong.of(NOW + 100));
        Demand d = NodeDemandEstimator.estimate(input(node("A", zero, base.hosts), queue("A", 0), 0), CONFIG);
        assertEquals(100, d.candidate(1).currentClearanceMs);
        assertEquals(1, d.requestedCapacity);
    }

    @Test void newCapacityUsesOnlyRunningHostsAndFitsIndividualMemory() {
        NodeStateSnapshot n = node("A", app("A", 100, List.of()), List.of(
                host(0, "RUNNING", 4, 4, 50), host(1, "OFF", 10, 10, 1000),
                host(2, "RUNNING", 2, 2, 100)));
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 0), 0), config(1, 8));
        assertEquals(1, d.requestedCapacity);
        assertEquals(2, d.candidate(1).additions.get(0).hostIndex);
        assertTrue(d.reasons.contains(Reason.HOST_LIMIT));
        assertTrue(d.reasons.contains(Reason.HOST_NOT_READY));
    }

    @Test void heterogeneousHostUsesProcessingRateRatherThanAddingCpuCounts() {
        Resources slowSpec = new Resources(2, .5, 1, 100, false);
        ApplicationState a = new ApplicationState("A-app", true, Optional.of(new InstanceSpec("slow", slowSpec)),
                40, 0, 0, 0, 0, 0, List.of(), new TaskSpec(10, 100, 10), 100, OptionalLong.of(NOW));
        Resources fast = new Resources(1, 2, 2, 200, false);
        HostState h = new HostState(0, "RUNNING", fast, fast, fast);
        Demand d = NodeDemandEstimator.estimate(input(node("A", a, List.of(h)), queue("A", 0), 0), config(1, 8));
        assertEquals(2, d.requestedCapacity, "Two lower-rate instances fit one faster physical core");
    }

    @Test void perCoreRequirementCannotBeMetByManySlowerCores() {
        Resources slow = new Resources(20, .5, 10, 1000, false);
        Demand d = NodeDemandEstimator.estimate(input(node("A", app("A", 10, List.of()),
                List.of(new HostState(0, "RUNNING", slow, slow, slow))), queue("A", 0), 0), CONFIG);
        assertEquals(0, d.requestedCapacity);
        assertTrue(Double.isInfinite(d.candidate(0).pressure));
        assertTrue(d.reasons.contains(Reason.HOST_LIMIT));
    }

    @Test void arrivalRequestsOnePreparationInstanceRegardlessOfDeviceCount() {
        NodeStateSnapshot n = node("A", 0, 0);
        List<MobilityForecastAdapter.Result> arrivals = new ArrayList<>();
        for (int i = 0; i < 5; i++) { arrivals.add(arrival(n, "D" + i)); }
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 0), arrivals,
                new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of()), oldHistory()), CONFIG);
        assertEquals(5, d.expectedArrivals);
        assertEquals(0, d.currentComputeWork.getAsDouble());
        assertEquals(0, d.workRequestedCapacity);
        assertEquals(1, d.requestedCapacity);
        ForecastSnapshot laterQueue = ForecastSnapshot.queue(RUN, "A", "ARIMA", "online-v1", "native",
                NOW, NOW, NOW + 60000, 0);
        Demand latePreparation = NodeDemandEstimator.estimate(input(n, laterQueue, arrivals,
                new BalanceInput.Timing(OptionalLong.of(2000), Map.of(), Set.of()), oldHistory()), CONFIG);
        assertTrue(latePreparation.reasons.contains(Reason.STARTUP_AFTER_FORECAST),
                "Position target precedes readiness even if workload target is later");
    }

    @Test void arrivalProtectsExistingCapacityFromShrink() {
        NodeStateSnapshot n = node("A", 0, 3);
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 0), List.of(arrival(n, "D")),
                new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of()), oldHistory()), CONFIG);
        assertEquals(3, d.requestedCapacity);
        assertTrue(d.reasons.contains(Reason.ARRIVAL_PROTECTION));
    }

    @Test void longerControlProjectionCanPrepareBeforeItsTargetWithoutInventingQueueBytes() {
        NodeStateSnapshot n = node("A", 0, 0);
        ForecastSnapshot nativePosition = ForecastSnapshot.position(RUN, "D", "ConstantVelocity", "baseline-v1", "native",
                NOW, NOW + 60000, new ForecastSnapshot.Point(0, .02), new ForecastSnapshot.Point(0, .015));
        var connection = Optional.of(new MobilityForecastAdapter.ConnectionObservation(RUN, "D", NOW, Optional.empty()));
        var services = List.of(new MobilityForecastAdapter.Service(n, "A-app"));
        var oneMinute = MobilityForecastAdapter.read(nativePosition, RUN, "D", NOW, 60000, connection, services, 1);
        var threeMinutes = MobilityForecastAdapter.read(nativePosition.extendPosition(180000), RUN, "D", NOW,
                180000, connection, services, 1);
        var config = new BalanceInput.Config(300000, 180000, 120000, 120000, 8, 10000);
        var queue = ForecastSnapshot.queue(RUN, "A", "ARIMA", "online-v1", "native", NOW, NOW, NOW + 180000, 0);
        var timing = new BalanceInput.Timing(OptionalLong.of(120000), Map.of(), Set.of());
        Demand shortLead = NodeDemandEstimator.estimate(input(n, queue, List.of(oneMinute), timing, oldHistory()), config);
        Demand extendedLead = NodeDemandEstimator.estimate(input(n, queue, List.of(threeMinutes), timing, oldHistory()), config);
        assertEquals(0, shortLead.expectedArrivals);
        assertEquals(1, extendedLead.expectedArrivals);
        assertEquals(0, extendedLead.currentComputeWork.orElseThrow());
        assertEquals(0, extendedLead.forecastQueueComputeWork.orElseThrow());
        assertEquals(0, extendedLead.workRequestedCapacity);
        assertEquals(1, extendedLead.requestedCapacity);
        assertFalse(extendedLead.reasons.contains(Reason.STARTUP_AFTER_FORECAST));
        assertEquals(NOW + 60000, nativePosition.prediction.orElseThrow().targetMs);
    }

    @Test void duplicateDeviceSignalsAreRejected() {
        NodeStateSnapshot n = node("A", 0, 0);
        MobilityForecastAdapter.Result r = arrival(n, "D");
        assertThrows(IllegalArgumentException.class, () -> NodeDemandEstimator.estimate(input(n, queue("A", 0),
                List.of(r, r), new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of()), oldHistory()), CONFIG));
    }

    @Test void expiredForeignForecastCannotBecomeZeroDemandOrShrinkPermission() {
        NodeStateSnapshot n = node("A", 10, 2);
        ForecastSnapshot foreign = ForecastSnapshot.queue("other", "A", "ARIMA", "v1", "x", NOW - 100, NOW, NOW + 1, 0);
        Demand d = NodeDemandEstimator.estimate(input(n, foreign, 0), CONFIG);
        assertTrue(d.estimable);
        assertTrue(d.forecastQueueComputeWork.isEmpty());
        assertEquals(2, d.requestedCapacity);
        assertEquals(ForecastSnapshot.Status.IDENTITY_MISMATCH, d.workload.status);
    }

    @Test void unknownHistoryRetainsButKnownLowDemandAllowsIdleRelease() {
        NodeStateSnapshot n = node("A", 0, 2);
        Demand unknown = NodeDemandEstimator.estimate(input(n, queue("A", 0), List.of(),
                new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of()), BalanceInput.History.unknown()), CONFIG);
        assertEquals(2, unknown.requestedCapacity);
        assertTrue(unknown.reasons.containsAll(Set.of(Reason.HOLD_PERIOD, Reason.COOLDOWN)));
        assertEquals(0, demand("A", 0, 2).requestedCapacity);
    }

    @Test void recentChangeAndShortLowDemandPreventShrink() {
        NodeStateSnapshot n = node("A", 0, 2);
        BalanceInput.History recent = new BalanceInput.History(OptionalLong.of(NOW - 1),
                OptionalLong.of(NOW - 1), OptionalLong.empty());
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 0), List.of(),
                new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of()), recent), CONFIG);
        assertEquals(2, d.requestedCapacity);
    }

    @Test void startingCapacityIsCountedOnceAndPinned() {
        NodeStateSnapshot n = node("A", app("A", 10, List.of(starting(0))), List.of(host(0, "RUNNING", 10, 9, 900)));
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 0), List.of(),
                new BalanceInput.Timing(OptionalLong.of(200), Map.of(0, NOW + 100), Set.of()), oldHistory()), CONFIG);
        assertTrue(d.estimable);
        assertEquals(1, d.requestedCapacity);
        assertEquals(1, d.reservedCapacity);
        assertEquals(0, d.readyCapacity);
        assertTrue(d.candidate(1).additions.isEmpty());
    }

    @Test void missingStartupEstimateDoesNotInventReadyCapacity() {
        NodeStateSnapshot n = node("A", app("A", 10, List.of(starting(0))), List.of(host(0, "RUNNING", 10, 9, 900)));
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 0), 0), CONFIG);
        assertFalse(d.estimable);
        assertEquals(1, d.requestedCapacity);
        assertTrue(d.reasons.contains(Reason.STARTUP_TIME_UNKNOWN));
    }

    @Test void drainingCapacityOccupiesBudgetButCannotTakeNewBatches() {
        NodeStateSnapshot n = node("A", 10, 1);
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 0), List.of(),
                new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of(0)), oldHistory()), CONFIG);
        assertEquals(2, d.requestedCapacity);
        assertTrue(Double.isInfinite(d.candidate(1).pressure));
        assertEquals(1, d.candidate(2).additions.size());
    }

    @Test void untrackedBusyTaskIsUnknownAndNeverConvertedToZero() {
        ComputeInstanceState busy = new ComputeInstanceState(0, "RUNNING", true, true,
                Optional.of(resources(1, 100)), OptionalInt.of(0), Optional.empty());
        Demand d = NodeDemandEstimator.estimate(input(node("A", app("A", 0, List.of(busy)),
                List.of(host(0, "RUNNING", 10, 9, 900))), queue("A", 0), 0), CONFIG);
        assertFalse(d.estimable);
        assertTrue(d.currentComputeWork.isEmpty());
        assertEquals(1, d.requestedCapacity);
        assertTrue(d.reasons.contains(Reason.UNKNOWN_TASK));
    }

    @Test void staleSnapshotBlocksPlanning() {
        NodeStateSnapshot n = node("A", 10, 1);
        NodeStateSnapshot stale = new NodeStateSnapshot(n.nodeId, NOW - 1, n.position, n.deviceCoverage,
                n.hosts, n.applications, n.broker);
        Demand d = NodeDemandEstimator.estimate(input(stale, queue("A", 0), 0), CONFIG);
        assertFalse(d.estimable);
        assertTrue(d.reasons.contains(Reason.STALE_STATE));
    }

    @Test void unsupportedMultiApplicationAggregationHoldsAllExistingCapacity() {
        NodeStateSnapshot n = node("A", 10, 1);
        NodeStateSnapshot multi = new NodeStateSnapshot(n.nodeId, NOW, n.position, n.deviceCoverage, n.hosts,
                List.of(n.applications.get(0), app("B", 20, List.of(ready(0)))), n.broker);
        Demand d = NodeDemandEstimator.estimate(input(multi, queue("A", 0), 0), CONFIG);
        assertFalse(d.estimable);
        assertEquals(2, d.requestedCapacity);
        assertTrue(d.reasons.contains(Reason.UNSUPPORTED_APPLICATIONS));
    }

    @Test void noDispatchScheduleMeansUnavailableNotImmediateExecution() {
        NodeStateSnapshot n = node("A", 10, 1);
        ApplicationState a = n.applications.get(0);
        ApplicationState stopped = new ApplicationState(a.applicationId, true, a.instanceSpec, 10, 0, 0, 0, 0, 0,
                a.computeInstances, a.taskSpec, 100, OptionalLong.empty());
        Demand d = NodeDemandEstimator.estimate(input(node("A", stopped, n.hosts), queue("A", 0), 0), CONFIG);
        assertFalse(d.estimable);
        assertTrue(d.reasons.contains(Reason.DISPATCH_UNAVAILABLE));
    }

    @Test void enormousQueuesAreBoundedWithoutDroppingDemand() {
        Demand d = demand("A", Long.MAX_VALUE, 1);
        assertFalse(d.estimable);
        assertEquals(1, d.requestedCapacity);
        assertTrue(d.reasons.contains(Reason.ESTIMATION_LIMIT));
    }

    @Test void incomingTransfersProtectCapacityWithoutInventingByteVolume() {
        NodeStateSnapshot n = node("A", 0, 2);
        ApplicationState a = n.applications.get(0);
        ApplicationState incoming = new ApplicationState(a.applicationId, true, a.instanceSpec, 0, 0, 0, 0, 0, 3,
                a.computeInstances, a.taskSpec, 100, OptionalLong.of(NOW));
        Demand d = NodeDemandEstimator.estimate(input(node("A", incoming, n.hosts), queue("A", 0), 0), CONFIG);
        assertEquals(2, d.requestedCapacity);
        assertEquals(0, d.currentComputeWork.getAsDouble());
        assertTrue(d.reasons.contains(Reason.INCOMING_TRANSFERS));
    }

    @Test void immutableOutputsAndRepeatedCalculationDoNotConsumeInputs() {
        BalanceInput input = input(node("A", 40, 1), queue("A", 0), 0);
        Demand a = NodeDemandEstimator.estimate(input, CONFIG), b = NodeDemandEstimator.estimate(input, CONFIG);
        assertEquals(a.requestedCapacity, b.requestedCapacity);
        assertEquals(40, input.node.queuedBytes);
        assertThrows(UnsupportedOperationException.class, () -> a.reasons.clear());
        assertThrows(UnsupportedOperationException.class, () -> a.candidates.clear());
        assertThrows(UnsupportedOperationException.class, () -> a.candidate(2).additions.clear());
    }

    @Test void invalidConfigurationAndFutureHistoryAreRejected() {
        assertThrows(IllegalArgumentException.class, () -> config(0, 8));
        assertThrows(IllegalArgumentException.class, () -> config(1, 1000));
        assertThrows(IllegalArgumentException.class, () -> input(node("A", 0, 0), queue("A", 0), List.of(),
                new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of()),
                new BalanceInput.History(OptionalLong.of(NOW + 1), OptionalLong.empty(), OptionalLong.empty())));
    }

    @Test void missingNewStartupTimeKeepsObservedEstimatesButNeverPromisesAnInstantVm() {
        NodeStateSnapshot n = node("A", 80, 1);
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 0), List.of(),
                new BalanceInput.Timing(OptionalLong.empty(), Map.of(), Set.of()), oldHistory()), CONFIG);
        assertTrue(d.estimable);
        assertEquals(1, d.requestedCapacity);
        assertTrue(d.reasons.contains(Reason.STARTUP_TIME_UNKNOWN));
        assertEquals(1500, d.candidate(1).currentClearanceMs);
    }

    @Test void uncertainMobilityDoesNotGrantShrinkPermission() {
        NodeStateSnapshot n = node("A", 0, 2);
        ForecastSnapshot position = ForecastSnapshot.position(RUN, "D", "HoldPosition", "", "native",
                NOW - 2000, NOW - 1000, new ForecastSnapshot.Point(0, 0), new ForecastSnapshot.Point(0, 0));
        MobilityForecastAdapter.Result r = MobilityForecastAdapter.read(position, RUN, "D", NOW, 60000,
                Optional.empty(), List.of(new MobilityForecastAdapter.Service(n, "A-app")), 1);
        Demand d = NodeDemandEstimator.estimate(input(n, queue("A", 0), List.of(r),
                new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of()), oldHistory()), CONFIG);
        assertEquals(2, d.requestedCapacity);
        assertTrue(d.reasons.contains(Reason.MOBILITY_UNCERTAIN));
    }

    @Test void minimumProcessingModeIsExplicitlyUnsupportedRatherThanMispriced() {
        ApplicationState a = app("A", 10, List.of());
        ApplicationState min = new ApplicationState(a.applicationId, true,
                Optional.of(new InstanceSpec("minimum", new Resources(1, 1, 1, 100, true))),
                10, 0, 0, 0, 0, 0, List.of(), a.taskSpec, a.dispatchIntervalMs, a.nextDispatchAtMs);
        Demand d = NodeDemandEstimator.estimate(input(node("A", min, node("A", 0, 0).hosts), queue("A", 0), 0), CONFIG);
        assertFalse(d.estimable);
        assertTrue(d.reasons.contains(Reason.UNSUPPORTED_RESOURCE_MODE));
    }
}
