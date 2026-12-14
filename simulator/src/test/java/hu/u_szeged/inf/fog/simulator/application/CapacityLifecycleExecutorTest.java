package hu.u_szeged.inf.fog.simulator.application;

import static org.junit.jupiter.api.Assertions.*;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.AlterableResourceConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.io.VirtualAppliance;
import hu.u_szeged.inf.fog.simulator.application.strategy.ApplicationStrategy;
import hu.u_szeged.inf.fog.simulator.iot.Device;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.balance.*;
import hu.u_szeged.inf.fog.simulator.provider.Instance;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.util.SimLogger;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.OptionalLong;
import java.util.Set;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** Actual Application.tick and native VM task execution; no mocked dispatch or model training. */
class CapacityLifecycleExecutorTest {
    static final long GIB = 1024L * 1024 * 1024;
    static final String RUN = "s07b-native";

    @BeforeEach void reset() {
        Timed.resetTimed(); Application.allApplications.clear(); ComputingAppliance.allComputingAppliances.clear();
        Device.allDevices.clear(); Instance.allInstances.clear(); SimLogger.setLogging(0, false);
        Application.totalProcessedSize = 0;
    }
    @AfterEach void cleanup() { reset(); }

    @Test void defaultModeStillUsesNativeCreationAndShutdown() throws Exception {
        Application app = node("one", 1); advance(100000); app.receivedData = 5120; app.subscribeApplication();
        advance(200000);
        assertNull(app.capacityControl); assertFalse(app.utilisedVms.isEmpty());
        assertEquals(5120, MobilityTaskMetrics.completedBytes(app));
        assertTrue(app.utilisedVms.stream().allMatch(v -> v.vm.getResourceAllocation() == null));
    }

    @Test void ownedApplicationCannotBypassBudgetWithNativeAutoCreation() throws Exception {
        Application app = node("one", 1); app.receivedData = 5120;
        PredictiveCapacityController c = controller(1); advance(100000);
        assertTrue(app.utilisedVms.isEmpty()); assertEquals(0, app.processedData);
        assertTrue(app.isSubscribed()); assertEquals(0, c.execution.commitments().memoryBytes);
    }

    @Test void nativeWorkCompletesAndAllCapacityAndTimersSettle() throws Exception {
        Application app = node("one", 1); app.receivedData = 3 * 5120;
        PredictiveCapacityController c = controller(1);
        List<Long> samples = new ArrayList<>();
        CapacitySimulationLoop.simulate(1000, 100000, 500000, (i, t) -> samples.add(t), ended -> {
            c.step(id -> queue(id, 0), List.of(), ended, ended);
            assertTrue(c.execution.commitments().processingPerMs <= .002 + 1e-12);
            assertTrue(c.execution.commitments().memoryBytes <= 4 * GIB);
        });
        assertTrue(c.execution.isFinished()); assertEquals(-1, Timed.getNextFire());
        assertEquals(3 * 5120, MobilityTaskMetrics.completedBytes(app));
        assertEquals(app.receivedData, app.processedData); assertEquals(3 * 5120, Application.totalProcessedSize);
        assertEquals(0, c.execution.commitments().memoryBytes); assertEquals(101, samples.size());
        assertTrue(c.execution.events().stream().anyMatch(e -> e.action == CapacityLifecycleExecutor.Action.RELEASED));
    }

    @Test void terminalDrainDoesNotInterruptRunningTask() throws Exception {
        Application app = node("one", 480); app.receivedData = 5120;
        PredictiveCapacityController c = controller(1); advance(100000); step(c);
        advance(3000); AppVm vm = app.utilisedVms.get(0); assertTrue(vm.isWorking);
        long bytes = MobilityTaskMetrics.runningBytes(app);
        c.step(id -> queue(id, 0), List.of(), true, true);
        assertTrue(c.execution.drainingInstanceIds("one").contains(vm.id));
        advance(2000); c.step(id -> queue(id, 0), List.of(), true, true);
        assertNotNull(vm.vm.getResourceAllocation()); assertTrue(vm.isWorking);
        assertEquals(bytes, MobilityTaskMetrics.runningBytes(app));
        advance(300000); c.step(id -> queue(id, 0), List.of(), true, true);
        assertNull(vm.vm.getResourceAllocation()); assertEquals(5120, MobilityTaskMetrics.completedBytes(app));
        assertTrue(c.execution.isFinished());
    }

    @Test void shrinkWaitsForObservedHoldAndDrainGrace() throws Exception {
        Application app = idleAfterWork(); PredictiveCapacityController c = current;
        long now = Timed.getFireCount(); step(c);
        assertEquals(now, c.history("one").lowDemandSinceMs.getAsLong());
        assertTrue(c.execution.drainingInstanceIds("one").isEmpty());
        advance(1000); step(c); assertTrue(c.execution.drainingInstanceIds("one").isEmpty());
        advance(1000); step(c); assertEquals(1, c.execution.drainingInstanceIds("one").size());
        assertNotNull(app.utilisedVms.get(0).vm.getResourceAllocation());
        advance(1000); step(c); assertNull(app.utilisedVms.get(0).vm.getResourceAllocation());
        assertEquals(Timed.getFireCount(), c.history("one").lastCapacityChangeMs.getAsLong());
    }

    @Test void newQueueCancelsPendingDrainAndUsesExistingCapacity() throws Exception {
        Application app = drainingAfterWork(); PredictiveCapacityController c = current;
        AppVm vm = app.utilisedVms.get(0); var allocation = vm.vm.getResourceAllocation();
        app.receivedData += 5120; advance(1); step(c);
        assertTrue(c.execution.drainingInstanceIds("one").isEmpty());
        assertSame(allocation, vm.vm.getResourceAllocation()); assertEquals(1, app.utilisedVms.size());
        advance(2000); assertEquals(10240, MobilityTaskMetrics.completedBytes(app));
        assertTrue(c.execution.events().stream().anyMatch(e -> e.action == CapacityLifecycleExecutor.Action.DRAIN_CANCELLED));
    }

    @Test void drainingVmGetsNoNewNativeTaskBeforeReassessment() throws Exception {
        Application app = drainingAfterWork(); AppVm vm = app.utilisedVms.get(0);
        app.receivedData += 5120; advance(2000);
        assertFalse(vm.isWorking); assertEquals(5120, app.receivedData - app.processedData);
        assertEquals(1, app.utilisedVms.size());
    }

    @Test void missingForecastRevokesShrinkInsteadOfMeaningZeroDemand() throws Exception {
        drainingAfterWork(); PredictiveCapacityController c = current;
        advance(1); c.step(id -> unavailable(id), List.of(), false, false);
        assertTrue(c.execution.drainingInstanceIds("one").isEmpty());
        assertEquals(4 * GIB, c.execution.commitments().memoryBytes);
        assertTrue(c.history("one").lowDemandSinceMs.isEmpty());
    }

    @Test void samplingEndAloneDoesNotAllowTerminalReleaseWhileUploadsCanContinue() throws Exception {
        idleAfterWork(); PredictiveCapacityController c = current;
        for (int i = 0; i < 4; i++) { advance(1000); c.step(id -> queue(id, 0), List.of(), true, false); }
        assertEquals(4 * GIB, c.execution.commitments().memoryBytes);
        assertTrue(c.execution.drainingInstanceIds("one").isEmpty()); assertFalse(c.execution.isFinished());
    }

    @Test void cachedShutdownInstanceRestartsWithFreshReceiptAndSameIdentity() throws Exception {
        Application app = drainingAfterWork(); PredictiveCapacityController c = current;
        AppVm vm = app.utilisedVms.get(0); advance(1000); step(c);
        assertNull(vm.vm.getResourceAllocation());
        app.receivedData += 5120; advance(1); step(c);
        assertEquals(1, app.utilisedVms.size()); assertSame(vm, app.utilisedVms.get(0));
        assertNotNull(vm.vm.getResourceAllocation()); assertEquals(1, vm.restartCounter);
        var old = c.execution.startReceipts().get(0); var latest = c.execution.startReceipts().get(1);
        assertEquals(CapacityStartExecutor.Stage.RELEASED, old.stage); assertFalse(old.nativeAllocationHeld);
        assertEquals(vm.id, latest.instanceId.getAsInt()); assertTrue(latest.nativeAllocationHeld);
        advance(3000); step(c); assertEquals(10240, MobilityTaskMetrics.completedBytes(app));
        assertFalse(c.execution.hasFailed()); assertEquals(4 * GIB, c.execution.commitments().memoryBytes);
    }

    @Test void globalBudgetMovesOnlyAfterActualReleaseAtFirstNode() throws Exception {
        Application a = node("a", 1), b = node("b", 1); a.receivedData = 5120;
        PredictiveCapacityController c = controller(1); advance(100000); step(c); advance(3000); step(c);
        assertEquals(5120, MobilityTaskMetrics.completedBytes(a));
        b.receivedData = 5120; advance(2000); step(c);
        assertEquals(1, c.execution.drainingInstanceIds("a").size()); assertTrue(b.utilisedVms.isEmpty());
        advance(1000); step(c); assertEquals(0, c.execution.commitments().memoryBytes);
        assertTrue(b.utilisedVms.isEmpty()); // Same decision still charges the not-yet-released A allocation.
        advance(1000); step(c); assertEquals(1, b.utilisedVms.size()); assertEquals(4 * GIB, c.execution.commitments().memoryBytes);
        advance(3000); assertEquals(5120, MobilityTaskMetrics.completedBytes(b));
    }

    @Test void mobilityArrivalPreparesCapacityWithoutInventingQueueBytes() throws Exception {
        Application app = node("one", 1); PredictiveCapacityController c = controller(1); advance(100000);
        long now = Timed.getFireCount();
        var forecast = ForecastSnapshot.position(RUN, "device", "ConstantVelocity", "baseline", "selected", now,
                now + 60000, new ForecastSnapshot.Point(47.7, 17.6), new ForecastSnapshot.Point(47.7, 16.6));
        var connection = new MobilityForecastAdapter.ConnectionObservation(RUN, "device", now, Optional.empty());
        c.step(id -> queue(id, 0), List.of(new PredictiveCapacityController.DeviceInput("device", forecast, connection)), false, false);
        assertEquals(1, c.latestPlan().nodes.get(0).demand.expectedArrivals);
        assertEquals(1, app.utilisedVms.size()); assertEquals(0, app.receivedData);
        assertEquals(0, c.latestPlan().nodes.get(0).demand.currentComputeWork.orElseThrow());
    }

    @Test void workloadForecastAloneCanPrepareCapacityWithoutChangingObservedQueue() throws Exception {
        Application app = node("one", 1); PredictiveCapacityController c = controller(1); advance(100000);
        c.step(id -> queue(id, 5120), List.of(), false, false);
        assertEquals(1, app.utilisedVms.size()); assertEquals(0, app.receivedData);
        assertTrue(c.latestPlan().nodes.get(0).demand.forecastQueueComputeWork.orElseThrow() > 0);
    }

    @Test void incomingTransfersPreventIdleRelease() throws Exception {
        Application app = drainingAfterWork(); PredictiveCapacityController c = current;
        app.incomingData = 1; advance(1); step(c);
        assertTrue(c.execution.drainingInstanceIds("one").isEmpty()); assertEquals(4 * GIB, c.execution.commitments().memoryBytes);
    }

    @Test void knownOutsideCoverageIsNotMistakenForMissingMobilityForecast() throws Exception {
        Application app = idleAfterWork(); PredictiveCapacityController c = current;
        for (int i = 0; i < 3; i++) {
            long now = Timed.getFireCount();
            var forecast = ForecastSnapshot.position(RUN, "device", "ConstantVelocity", "baseline", "selected", now,
                    now + 60000, new ForecastSnapshot.Point(47.7, 17.6), new ForecastSnapshot.Point(47.7, 17.7));
            var connection = new MobilityForecastAdapter.ConnectionObservation(RUN, "device", now, Optional.empty());
            c.step(id -> queue(id, 0), List.of(new PredictiveCapacityController.DeviceInput("device", forecast, connection)), false, false);
            assertFalse(c.latestPlan().nodes.get(0).demand.reasons.contains(NodeDemandEstimator.Reason.MOBILITY_UNCERTAIN));
            advance(1000);
        }
        assertEquals(1, c.execution.drainingInstanceIds("one").size()); assertNotNull(app.utilisedVms.get(0).vm.getResourceAllocation());
    }

    @Test void cancelledNativeStartupAbortsControlInsteadOfRetryingForever() throws Exception {
        Application app = node("one", 1); app.receivedData = 5120;
        PredictiveCapacityController c = controller(1); advance(100000); step(c);
        app.utilisedVms.get(0).vm.destroy(false); advance(1000);
        assertThrows(IllegalStateException.class, () -> step(c)); assertTrue(c.execution.hasFailed());
        int requests = c.execution.startReceipts().size(); advance(5000);
        assertEquals(requests, c.execution.startReceipts().size()); assertEquals(0, app.processedData);
        assertFalse(c.execution.isFinished());
    }

    @Test void reusedDecisionDoesNotIssueDuplicateNativeActions() throws Exception {
        node("one", 1).receivedData = 5120; PredictiveCapacityController c = controller(1); advance(100000); step(c);
        var plan = c.latestPlan(); int count = c.execution.startReceipts().size();
        c.execution.apply(RUN + "/capacity/0", plan, Set.of());
        assertEquals(count, c.execution.startReceipts().size());
        assertThrows(IllegalArgumentException.class, () -> c.execution.apply("replayed", plan, Set.of()));
    }

    @Test void foreignPhysicalReservationBlocksUnfundedNewStarts() throws Exception {
        Application app = idleAfterWork(); PredictiveCapacityController c = current; AppVm vm = app.utilisedVms.get(0);
        vm.vm.switchoff(false); var ra = vm.pm.allocateResources(app.instance.arc, true, PhysicalMachine.defaultAllocLen);
        // A foreign held allocation is visible in the global snapshot; it cannot be ignored.
        app.receivedData += 5120; advance(1); step(c);
        assertTrue(c.latestPlan().nodes.get(0).additionalReservations.isEmpty());
        assertTrue(c.execution.commitments().memoryBytes >= 4 * GIB); ra.cancel();
    }

    @Test void tooShortStartupAssumptionFailsBeforeOwnershipChanges() throws Exception {
        Application app = node("one", 1);
        var bad = new CapacityControlConfig(.002, 4 * GIB, demand(), 0, 1000, 1);
        assertThrows(IllegalArgumentException.class, () -> new PredictiveCapacityController(RUN, bad, List.of(app.computingAppliance)));
        assertNull(app.capacityControl);
    }

    @Test void ownershipCannotBeAttachedTwice() throws Exception {
        Application app = node("one", 1); controller(1);
        assertThrows(IllegalArgumentException.class, () -> controller(1)); assertNotNull(app.capacityControl);
    }

    @Test void controllerRejectsSameBoundaryAndEarlyTerminalClaim() throws Exception {
        node("one", 1); PredictiveCapacityController c = controller(1); advance(100000); step(c);
        assertThrows(IllegalArgumentException.class, () -> step(c)); advance(1);
        assertThrows(IllegalArgumentException.class, () -> c.step(id -> queue(id, 0), List.of(), false, true));
    }

    @Test void planUsesActualMutationTimeNotEarlierSampleLabel() throws Exception {
        node("one", 1); PredictiveCapacityController c = controller(1); List<Long> decisionTimes = new ArrayList<>();
        CapacitySimulationLoop.simulate(1000, 2000, 5000, (i, t) -> { }, ended -> {
            c.step(id -> queue(id, 0), List.of(), ended, ended);
            decisionTimes.add(c.latestPlan().decisionMs);
            assertTrue(c.latestPlan().decisionMs <= Timed.getFireCount());
        });
        assertTrue(decisionTimes.contains(1001L)); assertTrue(c.execution.isFinished());
    }


    @Test void idleForecastCapacityIsReassignedOnlyAfterNativeRelease() throws Exception {
        reclaimScenario(false);
    }
    @Test void warmupCapacityDoesNotBlockAnotherRealQueueIndefinitely() throws Exception {
        reclaimScenario(true);
    }
    @Test void workCompletedBetweenSamplesRestartsIdleEvidence() throws Exception {
        Application a=node("a",1);a.receivedData=5120;
        PredictiveCapacityController c=new PredictiveCapacityController(RUN,
                new CapacityControlConfig(.002,4*GIB,new BalanceInput.Config(240000,60000,2000,2000,8,1000,5000,2000),
                    1000,1000,1),List.copyOf(ComputingAppliance.allComputingAppliances));
        advance(100000);c.step(id->queue(id,5120),List.of(),false,false);
        advance(3000);c.step(id->queue(id,5120),List.of(),false,false);
        long first=c.history("a").observedIdleSinceMs.orElseThrow();
        a.receivedData+=5120;advance(3000);
        c.step(id->queue(id,5120),List.of(),false,false);
        assertEquals(10240,MobilityTaskMetrics.completedBytes(a));
        assertTrue(c.history("a").observedIdleSinceMs.orElseThrow()>first);
        assertEquals(Timed.getFireCount(),c.history("a").observedIdleSinceMs.orElseThrow());
    }

    private void reclaimScenario(boolean warming) throws Exception {
        Application a=node("a",1), b=node("b",1);a.receivedData=5120;
        PredictiveCapacityController c=new PredictiveCapacityController(RUN,
                new CapacityControlConfig(.002,4*GIB,new BalanceInput.Config(240000,60000,2000,2000,8,1000,5000,2000),
                    1000,1000,1),List.copyOf(ComputingAppliance.allComputingAppliances));
        java.util.function.Function<String,ForecastSnapshot> f=id->warming?unavailable(id):queue(id,id.equals("a")?5120:0);
        advance(100000);c.step(f,List.of(),false,false);advance(3000);c.step(f,List.of(),false,false);
        assertEquals(5120,MobilityTaskMetrics.completedBytes(a));
        assertTrue(c.history("a").observedIdleSinceMs.isPresent());
        b.receivedData=5120;advance(1000);c.step(f,List.of(),false,false);
        assertTrue(c.history("b").queueWithoutCapacitySinceMs.isPresent());
        advance(4000);c.step(f,List.of(),false,false);
        assertEquals(1,c.execution.drainingInstanceIds("a").size());assertTrue(b.utilisedVms.isEmpty());
        assertEquals(4*GIB,c.execution.commitments().memoryBytes);
        advance(1000);c.step(f,List.of(),false,false);
        assertNull(a.utilisedVms.get(0).vm.getResourceAllocation());assertTrue(b.utilisedVms.isEmpty());
        advance(1);c.step(f,List.of(),false,false);
        assertEquals(1,b.utilisedVms.size());assertEquals(4*GIB,c.execution.commitments().memoryBytes);
        advance(3000);c.step(f,List.of(),false,false);
        assertEquals(5120,MobilityTaskMetrics.completedBytes(b));assertFalse(c.execution.hasFailed());
    }

    private PredictiveCapacityController current;
    private Application idleAfterWork() throws Exception {
        Application app = node("one", 1); app.receivedData = 5120;
        current = controller(1); advance(100000); step(current); advance(3000);
        assertEquals(5120, MobilityTaskMetrics.completedBytes(app)); return app;
    }
    private Application drainingAfterWork() throws Exception {
        Application app = idleAfterWork(); step(current); advance(2000); step(current);
        assertEquals(1, current.execution.drainingInstanceIds("one").size()); return app;
    }
    private static Application node(String name, double work) throws Exception {
        ComputingAppliance node = new ComputingAppliance(Path.of("src/main/resources/demo/XML_examples/LPDS_16.xml").toString(),
                name, new GeoLocation(47.7, 16.6), 30);
        Instance spec = new Instance(name + "-spec", new VirtualAppliance(name + "-image", .01, 0, false, 1024),
                new AlterableResourceConstraints(2, .001, 4 * GIB), 0);
        Application app = new Application(name + "-app", 1000, 5120, work, true, new ApplicationStrategy() {
            @Override public void findApplication(long bytes) { }
        }, spec);
        node.addApplication(app); return app;
    }
    private static BalanceInput.Config demand() { return new BalanceInput.Config(240000, 60000, 2000, 2000, 8, 1000); }
    private static PredictiveCapacityController controller(int instances) {
        return new PredictiveCapacityController(RUN, new CapacityControlConfig(instances * .002, instances * 4 * GIB,
                demand(), 1000, 1000, 1), List.copyOf(ComputingAppliance.allComputingAppliances));
    }
    private static ForecastSnapshot queue(String id, double bytes) {
        long now = Timed.getFireCount(); return ForecastSnapshot.queue(RUN, id, "ARIMA", "online-v1", "selected",
                now, now, now + 60000, bytes);
    }
    private static ForecastSnapshot unavailable(String id) {
        return ForecastSnapshot.unavailable(ForecastSnapshot.Kind.QUEUED_BYTES, RUN, id,
                ForecastSnapshot.Status.WARMING_UP, OptionalLong.of(Timed.getFireCount()));
    }
    private static void step(PredictiveCapacityController c) { c.step(id -> queue(id, 0), List.of(), false, false); }
    private static void advance(long duration) { Timed.simulateUntil(Timed.getFireCount() + duration); }
}
