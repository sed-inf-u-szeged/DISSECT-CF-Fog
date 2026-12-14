package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static org.junit.jupiter.api.Assertions.*;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.AlterableResourceConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.io.VirtualAppliance;
import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.application.AppVm;
import hu.u_szeged.inf.fog.simulator.application.strategy.ApplicationStrategy;
import hu.u_szeged.inf.fog.simulator.iot.Device;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Demand;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Reason;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.ApplicationState;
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

/** Small native JVM fixtures; no Python training, UI changes or research performance experiment. */
class BalanceNativeContractTest {
    private static final long GIB = 1024L * 1024 * 1024;
    private static final BalanceInput.Config CONFIG = new BalanceInput.Config(120000, 60000, 60000, 60000, 8, 1000);

    @BeforeEach void reset() {
        Timed.resetTimed(); Application.allApplications.clear(); ComputingAppliance.allComputingAppliances.clear();
        Device.allDevices.clear(); Instance.allInstances.clear(); SimLogger.setLogging(0, false);
    }
    @AfterEach void cleanup() { reset(); }

    @Test void activeNativeTaskCannotBeAcceleratedByAddingInstances() throws Exception {
        ComputingAppliance node = activeTask();
        NodeStateSnapshot snapshot = NodeStateReader.read(node);
        Demand d = estimate(snapshot);
        assertTrue(d.estimable, d.reasons.toString());
        assertEquals(1, d.requestedCapacity);
        assertTrue(d.candidates.size() > 1);
        assertEquals(d.candidate(1).currentClearanceMs,
                d.candidates.get(d.candidates.size() - 1).currentClearanceMs);
        double remaining = snapshot.applications.get(0).remainingComputeWork.getAsDouble();
        double rate = snapshot.applications.get(0).computeInstances.get(0).allocated.get().totalProcessingPerMs;
        assertEquals(Math.ceil(remaining / rate), d.candidate(1).currentClearanceMs);
    }

    @Test void staleCheckpointIsRetainedConservativelyWithoutNativeAccountingSideEffects() throws Exception {
        ComputingAppliance node = activeTask();
        Timed.simulateUntil(Timed.getFireCount() + 10);
        NodeStateSnapshot snapshot = NodeStateReader.read(node);
        long clock = Timed.getFireCount(), next = Timed.getNextFire();
        double free = node.iaas.machines.get(0).freeCapacities.getTotalProcessingPower();
        long queued = snapshot.queuedBytes;
        Demand d = estimate(snapshot);
        assertTrue(d.estimable, d.reasons.toString());
        assertTrue(d.reasons.contains(Reason.STALE_CHECKPOINT_RETAINED));
        assertEquals(snapshot.remainingComputeWork.getAsDouble(), d.currentComputeWork.getAsDouble());
        CapacityBalancePolicy.Plan plan = CapacityBalancePolicy.plan(List.of(d),
                new CapacityBalancePolicy.Budget(.016, 32 * GIB, 0, 0), 0);
        assertEquals(0, plan.proposedAdditionalProcessingPerMs);
        NodeStateSnapshot after = NodeStateReader.read(node);
        assertEquals(snapshot.remainingComputeWork, after.remainingComputeWork);
        assertEquals(clock, Timed.getFireCount()); assertEquals(next, Timed.getNextFire());
        assertEquals(free, node.iaas.machines.get(0).freeCapacities.getTotalProcessingPower());
        assertEquals(queued, after.queuedBytes);
    }

    @Test void waitingWorkAndRunningWorkUseSeparateSlots() throws Exception {
        ComputingAppliance nativeNode = activeTask();
        NodeStateSnapshot n = NodeStateReader.read(nativeNode);
        ApplicationState a = n.applications.get(0);
        ApplicationState queued = new ApplicationState(a.applicationId, a.acceptsDeviceData, a.instanceSpec,
                5120, a.runningTasks, a.runningTaskInputBytes, a.completedTasks, a.completedTaskBytes,
                a.incomingTransfers, a.computeInstances, a.taskSpec, a.dispatchIntervalMs, a.nextDispatchAtMs);
        NodeStateSnapshot scenario = new NodeStateSnapshot(n.nodeId, n.observedAtMs, n.position, n.deviceCoverage,
                n.hosts, List.of(queued), n.broker);
        Demand d = estimate(scenario);
        assertTrue(d.estimable, d.reasons.toString());
        assertTrue(d.candidate(2).currentClearanceMs < d.candidate(1).currentClearanceMs);
        assertEquals(2, d.requestedCapacity);
        assertEquals(0, NodeStateReader.read(nativeNode).queuedBytes, "Hypothetical plan cannot alter native work");
    }

    @Test void fixedResourcePlacementsFitNativeHostAllocationWithReservations() throws Exception {
        ComputingAppliance node = createNode();
        Timed.simulateUntil(100000);
        Application app = application("plan-app");
        app.setComputingAppliance(node); node.applications.add(app);
        PhysicalMachine host = node.iaas.machines.get(0);
        PhysicalMachine.ResourceAllocation held = host.allocateResources(app.instance.arc, true, 60000);
        assertNotNull(held);
        NodeStateSnapshot snapshot = NodeStateReader.read(node);
        Demand d = estimate(snapshot);
        assertTrue(d.estimable, d.reasons.toString());
        NodeDemandEstimator.Candidate maximum = d.candidates.get(d.candidates.size() - 1);
        assertEquals(7, maximum.additions.size());
        List<PhysicalMachine.ResourceAllocation> actual = new ArrayList<>();
        for (NodeDemandEstimator.Placement placement : maximum.additions) {
            PhysicalMachine.ResourceAllocation allocation = node.iaas.machines.get(placement.hostIndex)
                    .allocateResources(app.instance.arc, true, 60000);
            assertNotNull(allocation);
            actual.add(allocation);
        }
        assertNull(host.allocateResources(app.instance.arc, true, 60000));
        actual.forEach(PhysicalMachine.ResourceAllocation::cancel); held.cancel();
    }

    private Demand estimate(NodeStateSnapshot snapshot) {
        long now = snapshot.observedAtMs;
        ForecastSnapshot forecast = ForecastSnapshot.queue("native-test", snapshot.nodeId,
                "ARIMA", "online-v1", "native-test", now, now, now + 60000, 0);
        return NodeDemandEstimator.estimate(new BalanceInput("native-test", now, snapshot, forecast, List.of(),
                new BalanceInput.Timing(OptionalLong.of(100000), Map.of(), Set.of()),
                BalanceInput.History.unknown()), CONFIG);
    }

    private ComputingAppliance activeTask() throws Exception {
        ComputingAppliance node = createNode();
        Timed.simulateUntil(100000);
        Application app = application("native-app");
        node.addApplication(app);
        // Prepare exactly one native compute instance; the original automatic creation loop
        // can otherwise create extra starting VMs before the first task ever begins.
        VirtualMachine vm = node.iaas.machines.get(0).requestVM(app.instance.va, app.instance.arc,
                node.iaas.repositories.get(0), 1)[0];
        app.utilisedVms.add(new AppVm(vm));
        Timed.simulateUntil(600000);
        assertEquals(VirtualMachine.State.RUNNING, vm.getState());
        app.receivedData = 5120; app.subscribeApplication();
        // simulateUntil stops early when the native event queue becomes empty.
        long start = Timed.getFireCount();
        for (long at = start + 10000; at <= start + 1000000; at += 10000) {
            Timed.simulateUntil(at);
            if (NodeStateReader.read(node).runningTasks > 0) { return node; }
        }
        fail("Native fixture did not start a task"); return node;
    }

    private ComputingAppliance createNode() {
        return new ComputingAppliance(Path.of("src/main/resources/demo/XML_examples/LPDS_16.xml").toString(),
                "native", new GeoLocation(47.7, 16.6), 30);
    }

    private Application application(String name) {
        Instance instance = new Instance(name + "-spec", new VirtualAppliance(name + "-image", 100, 0, false, 1024),
                new AlterableResourceConstraints(2, .001, 4 * GIB), 0);
        ApplicationStrategy noOffload = new ApplicationStrategy() {
            @Override public void findApplication(long bytes) { }
        };
        noOffload.activationRatio = Double.POSITIVE_INFINITY; noOffload.transferDivider = 2;
        return new Application(name, 60000, 5120, 480, true, noOffload, instance);
    }
}
