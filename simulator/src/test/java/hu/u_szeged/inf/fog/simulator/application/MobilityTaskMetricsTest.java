package hu.u_szeged.inf.fog.simulator.application;

import static org.junit.jupiter.api.Assertions.*;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.AlterableResourceConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.resourcemodel.ResourceConsumption;
import hu.mta.sztaki.lpds.cloud.simulator.io.NetworkNode.NetworkException;
import hu.mta.sztaki.lpds.cloud.simulator.io.VirtualAppliance;
import hu.u_szeged.inf.fog.simulator.application.strategy.ApplicationStrategy;
import hu.u_szeged.inf.fog.simulator.iot.Device;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateReader;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot;
import hu.u_szeged.inf.fog.simulator.provider.Instance;
import hu.u_szeged.inf.fog.simulator.util.SimLogger;
import java.nio.file.Path;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** Native compute fixtures plus fault injection at the VM submission boundary. */
class MobilityTaskMetricsTest {
    private ComputingAppliance node;
    private Application app;
    private AppVm tracked;
    private TestVm vm;

    @BeforeEach void reset() {
        Timed.resetTimed();
        Application.allApplications.clear();
        Application.totalProcessedSize = 0;
        Application.lastAction = 0;
        ComputingAppliance.allComputingAppliances.clear();
        Device.allDevices.clear();
        Instance.allInstances.clear();
        SimLogger.setLogging(0, false);
    }

    @AfterEach void cleanup() { reset(); }

    private void fixture(double fullWork) throws Exception {
        node = new ComputingAppliance(Path.of("src/main/resources/demo/XML_examples/LPDS_16.xml").toString(),
                "S02", new GeoLocation(47.7, 16.6), 30);
        Timed.simulateUntil(100000);
        Instance spec = new Instance("compute", new VirtualAppliance("compute-image", 100, 0, false, 1024),
                new AlterableResourceConstraints(2, .001, 4L * 1024 * 1024 * 1024), 0);
        ApplicationStrategy noOffload = new ApplicationStrategy() {
            @Override public void findApplication(long bytes) { fail("Unexpected offload"); }
        };
        noOffload.activationRatio = Double.POSITIVE_INFINITY;
        noOffload.transferDivider = 2;
        app = new Application("S02-app", 60000, 5120, fullWork, true, noOffload, spec);
        node.addApplication(app);
        PhysicalMachine host = node.iaas.machines.get(0);
        vm = new TestVm(spec.va);
        host.deployVM(vm, host.allocateResources(spec.arc, true, 60000), node.iaas.repositories.get(0));
        tracked = new AppVm(vm);
        app.utilisedVms.add(tracked);
        Timed.simulateUntil(600000);
        assertEquals(VirtualMachine.State.RUNNING, vm.getState());
        vm.calls = 0;
    }

    private void dispatch(long bytes) {
        app.receivedData = bytes;
        app.tick(Timed.getFireCount());
    }

    @Test void exposesBatchCostInProcessingUnitsAndNotQueueCapacity() throws Exception {
        fixture(480);
        assertEquals(5120, MobilityTaskMetrics.maxTaskInputBytes(app));
        assertEquals(480, MobilityTaskMetrics.fullTaskComputeWork(app));
        assertEquals(.09375, MobilityTaskMetrics.computeWorkPerInputByte(app));
        assertEquals(240, MobilityTaskMetrics.computeWorkForInput(app, 2560));
        assertEquals(0, MobilityTaskMetrics.computeWorkForInput(app, 0));
        assertEquals(480, MobilityTaskMetrics.computeWorkForInput(app, 5120));
        app.receivedData = 50000;
        NodeStateSnapshot snapshot = NodeStateReader.read(node);
        assertEquals(50000, snapshot.queuedBytes);
        assertEquals(5120, snapshot.applications.get(0).taskSpec.maxInputBytes);
        assertEquals(480, snapshot.applications.get(0).taskSpec.fullBatchComputeWork);
    }

    @Test void rejectsInvalidCostAndBatchInputsBeforeTaskAssignment() throws Exception {
        fixture(480);
        assertThrows(IllegalArgumentException.class, () -> MobilityTaskMetrics.computeWorkForInput(app, -1));
        assertThrows(IllegalArgumentException.class, () -> MobilityTaskMetrics.computeWorkForInput(app, 5121));
        app.tasksize = 0;
        assertThrows(IllegalArgumentException.class, () -> dispatch(5120));
        assertEquals(0, app.processedData);
        assertFalse(tracked.isWorking);
        app.tasksize = 5120;
        for (double invalid : new double[] {-1, Double.NaN, Double.POSITIVE_INFINITY}) {
            app.instructions = invalid;
            assertThrows(IllegalArgumentException.class, () -> MobilityTaskMetrics.computeWorkForInput(app, 1));
        }
        app.instructions = Double.MAX_VALUE;
        assertThrows(IllegalArgumentException.class, () -> MobilityTaskMetrics.computeWorkForInput(app, 2560));
        app.freq = 0;
        assertThrows(IllegalArgumentException.class, () -> MobilityTaskMetrics.dispatchIntervalMs(app));
    }

    @Test void dispatchScheduleIsAbsentUntilSubscribedAndNotASyntheticEstimate() throws Exception {
        fixture(480);
        assertEquals(60000, MobilityTaskMetrics.dispatchIntervalMs(app));
        assertFalse(MobilityTaskMetrics.nextDispatchAtMs(app).isPresent());
        app.subscribeApplication();
        long due = Timed.getFireCount() + 60000;
        assertEquals(due, MobilityTaskMetrics.nextDispatchAtMs(app).getAsLong());
        NodeStateSnapshot snapshot = NodeStateReader.read(node);
        assertEquals(due, snapshot.applications.get(0).nextDispatchAtMs.getAsLong());
        Timed.simulateUntil(due + 1);
        assertFalse(app.isSubscribed());
        assertFalse(MobilityTaskMetrics.nextDispatchAtMs(app).isPresent());
        assertEquals(due, snapshot.applications.get(0).nextDispatchAtMs.getAsLong());
    }

    @Test void partialTaskStartsCompletesAndPreservesNativeDurationAndBytes() throws Exception {
        fixture(480);
        long start = Timed.getFireCount();
        dispatch(2560);
        MobilityTaskMetrics.TaskWork work = MobilityTaskMetrics.taskWork(tracked).orElseThrow();
        assertEquals(2560, work.inputBytes);
        assertEquals(240, work.initialComputeWork);
        assertEquals(240, work.remainingComputeWork);
        assertEquals(start, work.startedAtMs);
        assertEquals(start, work.accountedAtMs.getAsLong());
        assertTrue(work.registered);
        assertEquals(2560, app.processedData);
        assertEquals(0, MobilityTaskMetrics.completedBytes(app));
        NodeStateSnapshot before = NodeStateReader.read(node);
        Timed.simulateUntil(start + 130000);
        assertEquals(0, MobilityTaskMetrics.runningBytes(app));
        assertFalse(MobilityTaskMetrics.taskWork(tracked).isPresent());
        assertNull(tracked.runningTask);
        assertEquals(2560, MobilityTaskMetrics.completedBytes(app));
        assertEquals(1, tracked.taskCounter);
        assertEquals(start + 120000, Application.lastAction);
        assertEquals(2560, Application.totalProcessedSize);
        assertEquals(0, NodeStateReader.read(node).remainingComputeWork.getAsDouble());
        assertEquals(240, before.remainingComputeWork.getAsDouble());
    }

    @Test void readingWorkDoesNotSettleNativeProgressAndReportsCheckpointAge() throws Exception {
        fixture(480);
        dispatch(5120);
        long start = Timed.getFireCount();
        Timed.simulateUntil(start + 60000);
        double before = tracked.runningTask.getUnProcessed();
        long clock = Timed.getFireCount(), next = Timed.getNextFire(), checkpoint = vm.getLastProcessingTime();
        NodeStateSnapshot first = NodeStateReader.read(node);
        for (int i = 0; i < 10; i++) { NodeStateReader.read(node); }
        assertEquals(before, tracked.runningTask.getUnProcessed());
        assertEquals(clock, Timed.getFireCount());
        assertEquals(next, Timed.getNextFire());
        assertEquals(checkpoint, vm.getLastProcessingTime());
        assertTrue(first.applications.get(0).computeInstances.get(0).taskWork.get()
                .accountedAtMs.getAsLong() < clock);
        assertEquals(0, tracked.taskCounter);
        // This is an explicit native checkpoint in the TEST, never in the reader.
        vm.getTotalProcessed();
        NodeStateSnapshot settled = NodeStateReader.read(node);
        assertTrue(settled.remainingComputeWork.getAsDouble() < before);
        assertEquals(360, settled.remainingComputeWork.getAsDouble(), .004);
        assertEquals(clock, settled.applications.get(0).computeInstances.get(0).taskWork.get()
                .accountedAtMs.getAsLong());
        assertEquals(before, first.remainingComputeWork.getAsDouble());
        assertEquals(5120, settled.runningTaskInputBytes, "Input bytes do not decrease during compute");
    }

    @Test void idleIsKnownZeroButUntrackedBusyTaskIsUnknown() throws Exception {
        fixture(480);
        assertEquals(0, NodeStateReader.read(node).remainingComputeWork.getAsDouble());
        tracked.isWorking = true;
        tracked.runningTaskBytes = 5120;
        NodeStateSnapshot unknown = NodeStateReader.read(node);
        assertFalse(unknown.applications.get(0).remainingComputeWork.isPresent());
        assertFalse(unknown.remainingComputeWork.isPresent());
        assertFalse(unknown.applications.get(0).computeInstances.get(0).taskWork.isPresent());
    }

    @Test void synchronousZeroWorkDoesNotReattachACompletedTask() throws Exception {
        fixture(0);
        dispatch(6000); // Full batch and a partial batch both complete in submit().
        assertEquals(2, tracked.taskCounter);
        assertEquals(6000, tracked.completedTaskBytes);
        assertEquals(6000, app.processedData);
        assertEquals(6000, Application.totalProcessedSize);
        assertEquals(0, tracked.runningTaskBytes);
        assertNull(tracked.runningTask);
        assertFalse(tracked.isWorking);
        assertEquals(0, NodeStateReader.read(node).remainingComputeWork.getAsDouble());
    }

    @Test void nodeSumsRealWorkAcrossTwoTasksAndKeepsInputSeparate() throws Exception {
        fixture(480);
        PhysicalMachine host = node.iaas.machines.get(0);
        TestVm second = new TestVm(app.instance.va);
        host.deployVM(second, host.allocateResources(app.instance.arc, true, 60000),
                node.iaas.repositories.get(0));
        app.utilisedVms.add(new AppVm(second));
        for (int step = 0; step < 20 && second.getState() != VirtualMachine.State.RUNNING; step++) {
            Timed.simulateUntil(Timed.getFireCount() + 20000);
        }
        assertEquals(VirtualMachine.State.RUNNING, second.getState());
        dispatch(7680);
        NodeStateSnapshot snapshot = NodeStateReader.read(node);
        assertEquals(2, snapshot.runningTasks);
        assertEquals(7680, snapshot.runningTaskInputBytes);
        assertEquals(720, snapshot.remainingComputeWork.getAsDouble());
        assertEquals(720, snapshot.applications.get(0).remainingComputeWork.getAsDouble());
        assertEquals(0, snapshot.queuedBytes);
        Timed.simulateUntil(Timed.getFireCount() + 250000);
        assertEquals(7680, NodeStateReader.read(node).completedTaskBytes);
        assertEquals(2, NodeStateReader.read(node).completedTasks);
        assertEquals(7680, Application.totalProcessedSize);
    }

    @Test void rejectedSubmissionRequeuesAndStopsTryingInTheSameTick() throws Exception {
        fixture(480);
        vm.mode = Mode.REJECT;
        dispatch(5120);
        assertEquals(1, vm.calls);
        assertUnassigned();
    }

    @Test void failureBeforeRegistrationDoesNotCreatePhantomWork() throws Exception {
        fixture(480);
        vm.mode = Mode.FAIL_BEFORE;
        dispatch(5120);
        assertEquals(1, vm.calls);
        assertUnassigned();
    }

    @Test void failureAfterRegistrationKeepsRealCpuWorkAndDoesNotDuplicateInput() throws Exception {
        fixture(480);
        vm.mode = Mode.FAIL_AFTER;
        dispatch(5120);
        assertEquals(1, vm.calls);
        assertTrue(tracked.isWorking);
        assertNotNull(tracked.runningTask);
        assertEquals(5120, app.processedData);
        assertEquals(0, NodeStateReader.read(node).queuedBytes);
        assertEquals(480, NodeStateReader.read(node).remainingComputeWork.getAsDouble());
        Timed.simulateUntil(Timed.getFireCount() + 250000);
        assertEquals(5120, tracked.completedTaskBytes);
        assertEquals(1, tracked.taskCounter);
        assertNull(tracked.runningTask);
        assertEquals(5120, Application.totalProcessedSize);
    }

    @Test void cancelledTaskReturnsInputToQueueWithoutCountingCompletion() throws Exception {
        fixture(480);
        dispatch(5120);
        ResourceConsumption task = tracked.runningTask;
        Timed.simulateUntil(Timed.getFireCount() + 60000);
        task.cancel();
        Timed.simulateUntil(Timed.getFireCount() + 10);
        assertUnassigned();
        task.cancel(); // Repeated native cancellation must not roll counters back twice.
        Timed.simulateUntil(Timed.getFireCount() + 10);
        assertUnassigned();
        app.tick(Timed.getFireCount());
        assertTrue(tracked.isWorking);
        Timed.simulateUntil(Timed.getFireCount() + 250000);
        assertEquals(5120, tracked.completedTaskBytes);
        assertEquals(1, tracked.taskCounter);
        assertEquals(5120, app.processedData);
    }

    @Test void detachedSuspendedWorkDoesNotPretendToHaveACurrentCheckpoint() throws Exception {
        fixture(480);
        dispatch(5120);
        Timed.simulateUntil(Timed.getFireCount() + 10000);
        assertTrue(tracked.runningTask.suspend());
        Timed.simulateUntil(Timed.getFireCount() + 10);
        MobilityTaskMetrics.TaskWork work = MobilityTaskMetrics.taskWork(tracked).orElseThrow();
        assertFalse(work.registered);
        assertFalse(work.accountedAtMs.isPresent());
        assertTrue(work.remainingComputeWork > 0 && work.remainingComputeWork < 480);
        assertEquals(5120, MobilityTaskMetrics.runningBytes(app));
        assertTrue(tracked.runningTask.registerConsumption());
        assertFalse(MobilityTaskMetrics.taskWork(tracked).get().accountedAtMs.isPresent(),
                "A resumed task awaiting scheduler settlement must not be dated at its first start");
    }

    private void assertUnassigned() {
        assertFalse(tracked.isWorking);
        assertNull(tracked.runningTask);
        assertEquals(0, tracked.runningTaskBytes);
        assertEquals(0, tracked.completedTaskBytes);
        assertEquals(0, tracked.taskCounter);
        assertEquals(0, app.processedData);
        assertEquals(0, Application.totalProcessedSize);
        assertEquals(5120, NodeStateReader.read(node).queuedBytes);
        assertEquals(0, NodeStateReader.read(node).remainingComputeWork.getAsDouble());
    }

    private enum Mode { NORMAL, REJECT, FAIL_BEFORE, FAIL_AFTER }

    private static final class TestVm extends VirtualMachine {
        private Mode mode = Mode.NORMAL;
        private int calls;
        TestVm(VirtualAppliance image) { super(image); }

        @Override public ResourceConsumption newComputeTask(double total, double limit,
                ResourceConsumption.ConsumptionEvent event) throws NetworkException {
            calls++;
            if (mode == Mode.REJECT) { return null; }
            if (mode == Mode.FAIL_BEFORE) { throw new NetworkException("S02 injected before registration"); }
            ResourceConsumption task = super.newComputeTask(total, limit, event);
            if (mode == Mode.FAIL_AFTER) { throw new NetworkException("S02 injected after registration"); }
            return task;
        }
    }
}
