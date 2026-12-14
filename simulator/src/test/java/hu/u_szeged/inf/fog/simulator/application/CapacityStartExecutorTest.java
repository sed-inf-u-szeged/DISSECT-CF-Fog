package hu.u_szeged.inf.fog.simulator.application;

import static org.junit.jupiter.api.Assertions.*;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VMManager.VMManagementException;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.AlterableResourceConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.ResourceConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.io.NetworkNode.NetworkException;
import hu.mta.sztaki.lpds.cloud.simulator.io.Repository;
import hu.mta.sztaki.lpds.cloud.simulator.io.StorageObject;
import hu.mta.sztaki.lpds.cloud.simulator.io.VirtualAppliance;
import hu.mta.sztaki.lpds.cloud.simulator.util.PowerTransitionGenerator;
import hu.mta.sztaki.lpds.cloud.simulator.util.PowerTransitionGenerator.PowerStateKind;
import hu.u_szeged.inf.fog.simulator.application.CapacityStartExecutor.Receipt;
import hu.u_szeged.inf.fog.simulator.application.CapacityStartExecutor.Stage;
import hu.u_szeged.inf.fog.simulator.application.strategy.ApplicationStrategy;
import hu.u_szeged.inf.fog.simulator.iot.Device;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.balance.*;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicy.Plan;
import hu.u_szeged.inf.fog.simulator.provider.Instance;
import hu.u_szeged.inf.fog.simulator.util.SimLogger;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.OptionalLong;
import java.util.Set;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** Native JVM startup/rollback/identity contracts, not an algorithm-performance experiment. */
class CapacityStartExecutorTest {
    static final long GIB = 1024L * 1024 * 1024;
    static final String RUN = "s07a-native";
    static final BalanceInput.Config CONFIG = new BalanceInput.Config(120000, 60000, 60000, 60000, 8, 1000);

    @BeforeEach void reset() {
        Timed.resetTimed(); Application.allApplications.clear(); ComputingAppliance.allComputingAppliances.clear();
        Device.allDevices.clear(); Instance.allInstances.clear(); SimLogger.setLogging(0, false);
    }
    @AfterEach void cleanup() { reset(); }

    @Test void constructionAndPlanningDoNotCreateNativeCapacity() throws Exception {
        Fixture f = fixture("one", false); long clock = Timed.getFireCount(), next = Timed.getNextFire();
        double free = f.host.freeCapacities.getTotalProcessingPower();
        CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000);
        assertEquals(2, additions(p)); assertTrue(e.receipts().isEmpty());
        assertTrue(f.app.utilisedVms.isEmpty()); assertEquals(free, f.host.freeCapacities.getTotalProcessingPower());
        assertEquals(clock, Timed.getFireCount()); assertEquals(next, Timed.getNextFire());
    }

    @Test void startupIsChargedOnceBeforeReadyAndLeavesWorkUntouched() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        long clock = Timed.getFireCount();
        List<Receipt> receipts = e.start("d1", plan(.004, 8 * GIB, 110000));
        assertEquals(2, receipts.size());
        assertTrue(receipts.stream().allMatch(r -> r.stage == Stage.IMAGE_TRANSFER && r.nativeAllocationHeld));
        assertEquals(.004, e.commitments().processingPerMs, 1e-12); assertEquals(8 * GIB, e.commitments().memoryBytes);
        assertEquals(0, NodeStateReader.read(f.node).applications.get(0).computeInstances.stream().filter(v -> v.ready).count());
        assertEquals(3 * 5120, f.app.receivedData); assertEquals(0, f.app.processedData);
        assertEquals(clock, Timed.getFireCount());
        assertTrue(f.app.utilisedVms.stream().allMatch(v -> v.pm == f.host && !v.isWorking));
    }

    @Test void nativeCallbacksRecordTransferBootAndActualReadyTimes() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        e.start("d1", plan(.004, 8 * GIB, 110000)); advance(200000);
        for (Receipt r : e.receipts()) {
            assertEquals(Stage.READY, r.stage); assertEquals(100000, r.idealBootProcessingMs);
            assertTrue(r.startupAtMs.getAsLong() >= r.requestedAtMs);
            assertTrue(r.readyAtMs.getAsLong() - r.startupAtMs.getAsLong() >= 100000);
            assertEquals(List.of(Stage.BUDGET_RESERVED, Stage.RESERVED, Stage.IMAGE_TRANSFER, Stage.STARTING, Stage.READY),
                    r.transitions.stream().map(t -> t.stage).collect(java.util.stream.Collectors.toList()));
        }
        assertEquals(.004, e.commitments().processingPerMs, 1e-12);
        assertEquals(2, NodeStateReader.read(f.node).applications.get(0).computeInstances.stream().filter(v -> v.ready).count());
    }

    @Test void sameDecisionAndPlanAreIdempotentAfterNativeTimeAdvances() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000); e.start("d1", p); advance(200000);
        assertEquals(2, e.start("d1", p).size()); assertEquals(2, f.app.utilisedVms.size());
        assertEquals(.004, e.commitments().processingPerMs, 1e-12);
    }

    @Test void decisionIdentityCannotBeReboundToAnotherPlan() throws Exception {
        fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan a = plan(.004, 8 * GIB, 110000), b = plan(.004, 8 * GIB, 110000);
        e.start("d1", a);
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", b));
        assertThrows(IllegalArgumentException.class, () -> e.start("d2", a));
    }

    @Test void wrongRunAndChangedBudgetAreRejectedBeforeNativeEffects() throws Exception {
        Fixture f = fixture("one", false); Plan p = plan(.004, 8 * GIB, 110000);
        var wrongRun = new CapacityStartExecutor("other", .004, 8 * GIB, List.of(f.node));
        assertThrows(IllegalArgumentException.class, () -> wrongRun.start("d1", p));
        assertThrows(IllegalArgumentException.class, () -> executor(.006, 8 * GIB).start("d1", p));
        assertTrue(f.app.utilisedVms.isEmpty());
    }

    @Test void oldEventBoundaryCannotExecuteEvenIfQueueLooksUnchanged() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000); advance(1);
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", p)); assertTrue(f.app.utilisedVms.isEmpty());
    }

    @Test void sameTickQueueChangeInvalidatesPlan() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000); f.app.receivedData++;
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", p)); assertTrue(f.app.utilisedVms.isEmpty());
    }

    @Test void sameTickSpecChangeInvalidatesPlan() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000);
        ((AlterableResourceConstraints) f.app.instance.arc).multiply(2);
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", p)); assertTrue(f.app.utilisedVms.isEmpty());
    }

    @Test void newNativeReservationInvalidatesPlanRatherThanOverbooking() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000);
        var held = f.host.allocateResources(f.app.instance.arc, true, 60000);
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", p));
        assertEquals(.002, e.commitments().processingPerMs, 1e-12); assertTrue(f.app.utilisedVms.isEmpty());
        held.cancel();
    }

    @Test void allNodesIncludingCloudMustBeInExecutionScope() throws Exception {
        Fixture first = fixture("fog", false); fixture("cloud", false);
        assertThrows(IllegalArgumentException.class, () -> new CapacityStartExecutor(RUN, .004, 8 * GIB, List.of(first.node)));
        CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000);
        assertEquals(2, e.start("d1", p).size()); assertEquals(.004, e.commitments().processingPerMs, 1e-12);
        assertEquals(2, ComputingAppliance.allComputingAppliances.stream().filter(n -> n.applications.get(0).utilisedVms.size() == 1).count());
    }

    @Test void topologyChangeRequiresNewExecutionScope() throws Exception {
        fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000); fixture("two", false);
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", p));
    }

    @Test void memoryBudgetIsNotInterchangeableWithComputeBudget() throws Exception {
        fixture("one", false); CapacityStartExecutor e = executor(.016, 4 * GIB);
        assertEquals(1, e.start("d1", plan(.016, 4 * GIB, 110000)).size());
        assertEquals(4 * GIB, e.commitments().memoryBytes);
    }

    @Test void reservationFailureCancelsWholeUnusedBatchWithoutCreatingVMs() throws Exception {
        Fixture f = fixture("one", true); CapacityStartExecutor e = executor(.004, 8 * GIB);
        ((FaultHost) f.host).failAllocation = 2;
        List<Receipt> receipts = e.start("d1", plan(.004, 8 * GIB, 110000));
        assertEquals(2, receipts.size());
        assertTrue(receipts.stream().allMatch(r -> r.stage == Stage.FAILED_RELEASED && !r.nativeAllocationHeld));
        assertTrue(f.app.utilisedVms.isEmpty()); assertEquals(0, e.commitments().processingPerMs);
        assertEquals(f.host.availableCapacities.getTotalProcessingPower(), f.host.freeCapacities.getTotalProcessingPower());
    }

    @Test void preBindDeploymentFailureReturnsUnusedReservationsAndStopsBatch() throws Exception {
        Fixture f = fixture("one", true); CapacityStartExecutor e = executor(.004, 8 * GIB);
        ((FaultHost) f.host).deploymentFailure = 1;
        List<Receipt> receipts = e.start("d1", plan(.004, 8 * GIB, 110000));
        assertTrue(receipts.stream().allMatch(r -> r.stage == Stage.FAILED_RELEASED));
        assertEquals(0, e.commitments().processingPerMs); assertEquals(1, f.app.utilisedVms.size());
        assertTrue(e.commitments().known);
    }

    @Test void postBindFailureRemainsVisibleAndChargedEvenInDestroyedNativeState() throws Exception {
        Fixture f = fixture("one", true); CapacityStartExecutor e = executor(.004, 8 * GIB);
        ((FaultHost) f.host).deploymentFailure = 2;
        List<Receipt> receipts = e.start("d1", plan(.004, 8 * GIB, 110000));
        assertEquals(Stage.FAILED_HELD, receipts.get(0).stage);
        assertTrue(receipts.get(0).nativeAllocationHeld);
        assertEquals(Stage.FAILED_RELEASED, receipts.get(1).stage);
        assertEquals(.002, e.commitments().processingPerMs, 1e-12);
        var state = NodeStateReader.read(f.node).applications.get(0).computeInstances.get(0);
        assertEquals("DESTROYED", state.state); assertTrue(state.allocated.isPresent()); assertFalse(state.ready);
        assertThrows(IllegalArgumentException.class, () -> e.start("d2", plan(.004, 8 * GIB, 110000)));
    }

    @Test void asynchronousImageCancellationReleasesOnlyAfterNativeReceipt() throws Exception {
        Fixture f = fixture("one", false, 5000000); CapacityStartExecutor e = executor(.002, 4 * GIB);
        e.start("d1", plan(.002, 4 * GIB, 110000));
        advance(10); // Let the transfer register after network latency, before it completes.
        f.app.utilisedVms.get(0).vm.destroy(false);
        assertEquals(.002, e.commitments().processingPerMs, 1e-12, "Cancellation is asynchronous");
        advance(20);
        assertEquals(Stage.FAILED_RELEASED, e.receipts().get(0).stage);
        assertEquals(0, e.commitments().processingPerMs); assertEquals(0, e.commitments().memoryBytes);
    }

    @Test void cancellationBeforeTransferRegistrationCanReleaseSynchronously() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.002, 4 * GIB);
        e.start("d1", plan(.002, 4 * GIB, 110000));
        f.app.utilisedVms.get(0).vm.destroy(false);
        assertNull(f.app.utilisedVms.get(0).vm.getResourceAllocation());
        assertEquals(Stage.FAILED_RELEASED, e.receipts().get(0).stage);
        assertEquals(0, e.commitments().processingPerMs);
    }

    @Test void laterDeploymentFailurePreservesEarlierStartAndCancelsOnlyUnusedTail() throws Exception {
        Fixture f = fixture("one", true); CapacityStartExecutor e = executor(.006, 12 * GIB);
        FaultHost host = (FaultHost) f.host; host.deploymentFailure = 2; host.failDeploymentAt = 2;
        List<Receipt> receipts = e.start("d1", plan(.006, 12 * GIB, 110000));
        assertEquals(3, receipts.size());
        assertEquals(Stage.IMAGE_TRANSFER, receipts.get(0).stage);
        assertEquals(Stage.FAILED_HELD, receipts.get(1).stage);
        assertEquals(Stage.FAILED_RELEASED, receipts.get(2).stage);
        assertEquals(.004, e.commitments().processingPerMs, 1e-12);
        advance(200000); assertEquals(Stage.READY, e.receipts().get(0).stage);
        assertEquals(Stage.FAILED_HELD, e.receipts().get(1).stage);
        assertEquals(2, f.app.utilisedVms.size());
    }

    @Test void nativeReservationOwnsImmutableResourceSpec() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.002, 4 * GIB);
        e.start("d1", plan(.002, 4 * GIB, 110000));
        ((AlterableResourceConstraints) f.app.instance.arc).multiply(2);
        assertEquals(.002, f.app.utilisedVms.get(0).vm.getResourceAllocation().allocated.getTotalProcessingPower(), 1e-12);
        assertEquals(4 * GIB, e.commitments().memoryBytes);
    }

    @Test void existingReadyVMReleaseIsObservedButNeverInitiatedHere() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.002, 4 * GIB);
        e.start("d1", plan(.002, 4 * GIB, 110000)); advance(200000);
        long ready = e.receipts().get(0).readyAtMs.orElseThrow();
        assertEquals(.002, e.commitments().processingPerMs, 1e-12);
        f.app.utilisedVms.get(0).vm.switchoff(false);
        assertEquals(Stage.RELEASED, e.receipts().get(0).stage);
        assertEquals(ready, e.receipts().get(0).readyAtMs.orElseThrow()); assertEquals(0, e.commitments().processingPerMs);
    }

    @Test void pendingStartsDoNotTriggerDuplicateRequestsOnNextPlan() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        e.start("d1", plan(.004, 8 * GIB, 110000));
        Plan next = plan(.004, 8 * GIB, 110000, e);
        assertEquals(0, additions(next)); assertTrue(e.start("d2", next).isEmpty());
        assertEquals(2, f.app.utilisedVms.size()); assertEquals(.004, e.commitments().processingPerMs, 1e-12);
    }

    @Test void missingImageIsRejectedBeforeAnyResourceAllocation() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000);
        f.node.iaas.repositories.get(0).deregisterObject(f.app.instance.va);
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", p));
        assertEquals(0, e.commitments().processingPerMs); assertTrue(f.app.utilisedVms.isEmpty());
    }

    @Test void insufficientImageStorageIsRejectedBeforeComputeReservation() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000);
        assertTrue(f.host.localDisk.registerObject(new StorageObject("fill", f.host.localDisk.getFreeStorageCapacity(), false)));
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", p)); assertEquals(0, e.commitments().processingPerMs);
    }

    @Test void fullDelayEstimateCannotBeShorterThanNativeSingleCoreBootWork() throws Exception {
        fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 99999);
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", p)); assertEquals(0, e.commitments().processingPerMs);
    }

    @Test void overdueEstimateDoesNotBecomeReadyOrReenterPlanningAsPastTimestamp() throws Exception {
        fixture("one", false); CapacityStartExecutor e = executor(.002, 4 * GIB);
        e.start("d1", plan(.002, 4 * GIB, 100000)); advance(100001);
        Receipt r = e.receipts().get(0);
        assertEquals(Stage.STARTING, r.stage); assertTrue(r.estimateOverdue);
        assertTrue(r.readyAtMs.isEmpty()); assertEquals(.002, e.commitments().processingPerMs, 1e-12);
        assertTrue(e.planningTiming("one", OptionalLong.of(110000), Set.of()).startingReadyAtMs.isEmpty());
        assertFalse(plan(.002, 4 * GIB, 110000, e).nodes.get(0).demand.estimable);
    }

    @Test void successfulReadyTimeCanReportThatOriginalEstimateWasMissed() throws Exception {
        fixture("one", false); CapacityStartExecutor e = executor(.002, 4 * GIB);
        e.start("d1", plan(.002, 4 * GIB, 100000)); advance(200000);
        Receipt r = e.receipts().get(0); assertEquals(Stage.READY, r.stage); assertTrue(r.estimateOverdue);
        assertTrue(r.readyAtMs.getAsLong() > r.estimatedReadyAtMs.getAsLong());
    }

    @Test void receiptCollectionsAreImmutableAndOldSnapshotsDoNotChange() throws Exception {
        fixture("one", false); CapacityStartExecutor e = executor(.002, 4 * GIB);
        List<Receipt> old = e.start("d1", plan(.002, 4 * GIB, 110000));
        assertThrows(UnsupportedOperationException.class, old::clear);
        assertThrows(UnsupportedOperationException.class, old.get(0).transitions::clear);
        advance(200000); assertEquals(Stage.IMAGE_TRANSFER, old.get(0).stage);
        assertTrue(old.get(0).readyAtMs.isEmpty()); assertEquals(Stage.READY, e.receipts().get(0).stage);
    }

    @Test void allocatedBrokerUsesHostSpaceButNotComputeBudget() throws Exception {
        Fixture f = fixture("one", false);
        var broker = f.host.requestVM(f.app.instance.va, ComputingAppliance.brokerArc,
                f.node.iaas.repositories.get(0), 1)[0];
        f.node.broker = new AppVm(broker);
        CapacityStartExecutor e = executor(.004, 8 * GIB);
        e.start("d1", plan(.004, 8 * GIB, 110000));
        assertEquals(.004, e.commitments().processingPerMs, 1e-12);
        assertEquals(.005, f.host.getCapacities().getTotalProcessingPower()
                - f.host.freeCapacities.getTotalProcessingPower(), 1e-12);
        assertEquals(8 * GIB, e.commitments().memoryBytes);
    }

    @Test void heldNativeReservationIsCountedOnceAndPlannerDoesNotDuplicateIt() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        var held = f.host.allocateResources(f.app.instance.arc, true, 60000);
        assertEquals(.002, e.commitments().processingPerMs, 1e-12);
        assertEquals(4 * GIB, e.commitments().memoryBytes);
        assertTrue(e.start("d1", plan(.004, 8 * GIB, 110000)).isEmpty());
        held.cancel(); assertEquals(0, e.commitments().processingPerMs);
    }

    @Test void nativeCallbackCannotReenterStartTransaction() throws Exception {
        Fixture f = fixture("one", true); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000);
        ((FaultHost) f.host).beforeDeploy = () -> {
            assertThrows(IllegalArgumentException.class, () -> e.start("nested", p));
            assertThrows(IllegalArgumentException.class, e::commitments);
        };
        assertEquals(2, e.start("d1", p).size()); assertEquals(2, f.app.utilisedVms.size());
    }

    @Test void physicalConstraintFailureDoesNotSilentlyChooseAnotherHost() throws Exception {
        Fixture f = fixture("one", true); CapacityStartExecutor e = executor(.004, 8 * GIB);
        ((FaultHost) f.host).failAllocation = 1;
        assertTrue(e.start("d1", plan(.004, 8 * GIB, 110000)).stream().allMatch(r -> r.stage == Stage.FAILED_RELEASED));
        assertEquals(0, e.commitments().processingPerMs);
    }

    @Test void aggregateImageStorageIsCheckedForWholeBatch() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.004, 8 * GIB);
        Plan p = plan(.004, 8 * GIB, 110000);
        assertTrue(f.host.localDisk.registerObject(new StorageObject("fill",
                f.host.localDisk.getFreeStorageCapacity() - 1500, false)));
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", p));
        assertEquals(0, e.commitments().processingPerMs); assertTrue(f.app.utilisedVms.isEmpty());
    }

    @Test void remoteImageModeRequiresItsOwnExplicitContract() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.002, 4 * GIB);
        f.app.instance.va.setBgNetworkLoad(1);
        assertThrows(IllegalArgumentException.class, () -> e.start("d1", plan(.002, 4 * GIB, 110000)));
        assertEquals(0, e.commitments().processingPerMs);
    }

    @Test void externalRestartCannotMasqueradeAsOriginalReadyReceipt() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.002, 4 * GIB);
        e.start("d1", plan(.002, 4 * GIB, 110000)); advance(200000);
        VirtualMachine vm = f.app.utilisedVms.get(0).vm; vm.switchoff(false);
        assertEquals(Stage.RELEASED, e.receipts().get(0).stage);
        var newAllocation = f.host.allocateResources(f.app.instance.arc, true, 60000);
        vm.switchOn(newAllocation, null);
        assertEquals(Stage.FAILED_HELD, e.receipts().get(0).stage);
        assertEquals(.002, e.commitments().processingPerMs, 1e-12);
    }

    @Test void proposedIdleReleaseDoesNotFreeResourcesInStartOnlyStage() throws Exception {
        Fixture f = fixture("one", false); CapacityStartExecutor e = executor(.002, 4 * GIB);
        e.start("d1", plan(.002, 4 * GIB, 110000)); advance(200000);
        f.app.receivedData = 0;
        long now = Timed.getFireCount();
        var input = new BalanceInput(RUN, now, NodeStateReader.read(f.node),
                ForecastSnapshot.queue(RUN, "one", "ARIMA", "v1", "fixture", now, now, now + 60000, 0),
                List.of(), e.planningTiming("one", OptionalLong.of(110000), Set.of()),
                new BalanceInput.History(OptionalLong.of(0), OptionalLong.of(0), OptionalLong.empty()));
        Plan release = CapacityBalancePolicy.plan(List.of(NodeDemandEstimator.estimate(input, CONFIG)),
                new CapacityBalancePolicy.Budget(.002, 4 * GIB, 0, 0), 0);
        assertEquals(1, release.nodes.get(0).proposedIdleReleaseIds.size());
        assertTrue(e.start("release-plan", release).isEmpty());
        assertEquals(.002, e.commitments().processingPerMs, 1e-12);
        assertEquals(VirtualMachine.State.RUNNING, f.app.utilisedVms.get(0).vm.getState());
    }

    private static void advance(long duration) { Timed.simulateUntil(Timed.getFireCount() + duration); }
    private static int additions(Plan p) { return p.nodes.stream().mapToInt(n -> n.additionalReservations.size()).sum(); }
    private static CapacityStartExecutor executor(double compute, long memory) {
        return new CapacityStartExecutor(RUN, compute, memory, List.copyOf(ComputingAppliance.allComputingAppliances));
    }
    private static Plan plan(double compute, long memory, long delay) { return plan(compute, memory, delay, null); }
    private static Plan plan(double compute, long memory, long delay, CapacityStartExecutor executor) {
        List<NodeDemandEstimator.Demand> demands = new ArrayList<>();
        for (ComputingAppliance node : ComputingAppliance.allComputingAppliances) {
            long now = Timed.getFireCount();
            var timing = executor == null ? new BalanceInput.Timing(OptionalLong.of(delay), Map.of(), Set.of())
                    : executor.planningTiming(node.name, OptionalLong.of(delay), Set.of());
            var forecast = ForecastSnapshot.queue(RUN, node.name, "ARIMA", "online-v1", "native-test", now, now, now + 60000, 0);
            demands.add(NodeDemandEstimator.estimate(new BalanceInput(RUN, now, NodeStateReader.read(node), forecast,
                    List.of(), timing, BalanceInput.History.unknown()), CONFIG));
        }
        return CapacityBalancePolicy.plan(demands, new CapacityBalancePolicy.Budget(compute, memory, 0, 0), 0);
    }
    private Fixture fixture(String name, boolean faults) throws Exception { return fixture(name, faults, 1024); }
    private Fixture fixture(String name, boolean faults, long imageBytes) throws Exception {
        ComputingAppliance node = new ComputingAppliance(Path.of("src/main/resources/demo/XML_examples/LPDS_16.xml").toString(),
                name, new GeoLocation(47.7, 16.6), 30);
        advance(100000);
        PhysicalMachine host = node.iaas.machines.get(0);
        if (faults) {
            node.iaas.deregisterHost(host);
            host = new FaultHost(); node.iaas.registerHost(host); advance(10);
        }
        Instance instance = new Instance(name + "-spec", new VirtualAppliance(name + "-image", 100, 0, false, imageBytes),
                new AlterableResourceConstraints(2, .001, 4 * GIB), 0);
        ScheduledApplication app = new ScheduledApplication(name + "-app", instance);
        app.setComputingAppliance(node); node.applications.add(app); app.startSchedule(); app.receivedData = 3 * 5120;
        return new Fixture(node, app, host);
    }
    private static final class Fixture {
        final ComputingAppliance node; final ScheduledApplication app; final PhysicalMachine host;
        Fixture(ComputingAppliance node, ScheduledApplication app, PhysicalMachine host) {
            this.node = node; this.app = app; this.host = host;
        }
    }
    /** Real native VM/PM events, but no original auto-scaling while S07b is not wired. */
    private static final class ScheduledApplication extends Application {
        ScheduledApplication(String name, Instance instance) {
            super(name, 60000, 5120, 480, true, new ApplicationStrategy() {
                @Override public void findApplication(long bytes) { }
            }, instance);
        }
        void startSchedule() { subscribe(60000); }
        @Override public void tick(long fires) { }
    }
    private static final class FaultHost extends PhysicalMachine {
        int calls, failAllocation, deploymentFailure, deployments, failDeploymentAt = 1;
        Runnable beforeDeploy;
        FaultHost() {
            super(16, .001, 32 * GIB, disk(), 1, 1,
                    PowerTransitionGenerator.generateTransitions(20, 296, 493, 50, 100).get(PowerStateKind.host));
        }
        static Repository disk() {
            var powers = PowerTransitionGenerator.generateTransitions(20, 296, 493, 50, 100);
            return new Repository(5000000000000L, "pluto", 250000, 250000, 50000, Map.of("ceph", 5),
                    powers.get(PowerStateKind.storage), powers.get(PowerStateKind.network));
        }
        @Override public ResourceAllocation allocateResources(ResourceConstraints rc, boolean strict, int validity)
                throws VMManagementException {
            if (++calls == failAllocation) { return null; }
            return super.allocateResources(rc, strict, validity);
        }
        @Override public void deployVM(VirtualMachine vm, ResourceAllocation allocation, Repository source)
                throws VMManagementException, NetworkException {
            if (beforeDeploy != null) { beforeDeploy.run(); }
            if (++deployments == failDeploymentAt) {
                if (deploymentFailure == 2) { vm.setResourceAllocation(allocation); }
                if (deploymentFailure != 0) { throw new VMManagementException("Injected deployment failure"); }
            }
            super.deployVM(vm, allocation, source);
        }
    }
}
