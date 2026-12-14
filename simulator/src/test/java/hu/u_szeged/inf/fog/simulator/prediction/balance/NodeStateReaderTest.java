package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static org.junit.jupiter.api.Assertions.*;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.AlterableResourceConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.io.VirtualAppliance;
import hu.u_szeged.inf.fog.simulator.application.AppVm;
import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.application.MobilityTaskMetrics;
import hu.u_szeged.inf.fog.simulator.application.strategy.ApplicationStrategy;
import hu.u_szeged.inf.fog.simulator.iot.Device;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.CoverageKind;
import hu.u_szeged.inf.fog.simulator.provider.Instance;
import hu.u_szeged.inf.fog.simulator.util.SimLogger;
import java.nio.file.Path;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** Small native-state fixtures; no model training, experiment run, or production-loop wiring. */
class NodeStateReaderTest {
    private static final long GIB = 1024L * 1024 * 1024;
    private static final Path RESOURCES = Path.of("src/main/resources/demo");

    @BeforeEach void reset() {
        Timed.resetTimed();
        Application.allApplications.clear();
        ComputingAppliance.allComputingAppliances.clear();
        Device.allDevices.clear();
        Instance.allInstances.clear();
        SimLogger.setLogging(0, false);
    }

    @AfterEach void cleanup() { reset(); }

    @Test void readsConfiguredHardwareAndConvertsCoverageToMeters() {
        ComputingAppliance local = node("local", "XML_examples/LPDS_16.xml", 30);
        Application a = attach(local, "local-app", 2, true);
        ComputingAppliance regional = node("regional", "XML_examples/LPDS_32.xml", 12);
        attach(regional, "regional-app", 4, true);
        NodeStateSnapshot l = NodeStateReader.read(local), r = NodeStateReader.read(regional);
        assertEquals(16, l.hosts.get(0).total.cpuCount);
        assertEquals(32 * GIB, l.hosts.get(0).total.memoryBytes);
        assertEquals(.016, l.hosts.get(0).total.totalProcessingPerMs, 1e-12);
        assertEquals(32, r.hosts.get(0).total.cpuCount);
        assertEquals(64 * GIB, r.hosts.get(0).total.memoryBytes);
        assertEquals(30000, l.deviceCoverage.radiusMeters.getAsLong());
        assertEquals(12000, r.deviceCoverage.radiusMeters.getAsLong());
        assertEquals(CoverageKind.FINITE, l.deviceCoverage.kind);
        assertEquals(a.instance.arc.getTotalProcessingPower(),
                l.applications.get(0).instanceSpec.get().requested.totalProcessingPerMs);
        assertEquals(2, l.applications.get(0).instanceSpec.get().requested.cpuCount);
        assertEquals(4, r.applications.get(0).instanceSpec.get().requested.cpuCount);
    }

    @Test void cloudRetainsHeterogeneousHostsWithoutInventingDeviceCoverage() {
        ComputingAppliance cloud = node("Budapest_cloud", "LPDS_original.xml", 30);
        attach(cloud, "cloud-app", 8, false);
        NodeStateSnapshot state = NodeStateReader.read(cloud);
        assertEquals(12, state.hosts.size());
        assertEquals(CoverageKind.NOT_APPLICABLE, state.deviceCoverage.kind);
        assertFalse(state.deviceCoverage.radiusMeters.isPresent());
        assertTrue(state.hosts.stream().map(h -> h.total.processingPerCorePerMs).distinct().count() > 1);
        for (int i = 0; i < state.hosts.size(); i++) {
            assertEquals(cloud.iaas.machines.get(i).getCapacities().getRequiredCPUs(), state.hosts.get(i).total.cpuCount);
            assertEquals(cloud.iaas.machines.get(i).getCapacities().getTotalProcessingPower(),
                    state.hosts.get(i).total.totalProcessingPerMs);
        }
    }

    @Test void distinguishesUnboundedCoverageFromZeroAndNotApplicable() {
        ComputingAppliance node = node("unbounded", "XML_examples/LPDS_16.xml", 0);
        attach(node, "app", 2, true);
        NodeStateSnapshot state = NodeStateReader.read(node);
        assertEquals(CoverageKind.UNBOUNDED, state.deviceCoverage.kind);
        assertFalse(state.deviceCoverage.radiusMeters.isPresent());
    }

    @Test void readsQueueAndTransferCountsPerApplicationWithoutTreatingAssignedAsCompleted() {
        ComputingAppliance node = node("multi", "XML_examples/LPDS_16.xml", 30);
        Application a = attach(node, "a", 2, true), b = attach(node, "b", 4, false);
        a.receivedData = 1000; a.processedData = 400; a.incomingData = 2;
        b.receivedData = 700; b.processedData = 100; b.incomingData = 3;
        NodeStateSnapshot state = NodeStateReader.read(node);
        assertEquals(1200, state.queuedBytes);
        assertEquals(5, state.incomingTransfers);
        assertEquals(0, state.completedTasks);
        assertEquals(0, state.completedTaskBytes);
        assertEquals(600, state.applications.get(0).queuedBytes);
        assertEquals(600, state.applications.get(1).queuedBytes);
        assertEquals(0, state.applications.get(0).remainingComputeWork.getAsDouble());
    }

    @Test void copiesValuesAndCollectionsInsteadOfExposingLiveState() {
        ComputingAppliance node = node("copy", "XML_examples/LPDS_16.xml", 30);
        Application app = attach(node, "app", 2, true);
        app.receivedData = 123;
        NodeStateSnapshot before = NodeStateReader.read(node);
        app.receivedData = 456;
        node.geoLocation.latitude = 40;
        app.instance.arc.multiply(2);
        attach(node, "second", 2, false);
        NodeStateSnapshot after = NodeStateReader.read(node);
        assertEquals(123, before.queuedBytes);
        assertEquals(456, after.queuedBytes);
        assertEquals(47.7, before.position.get().latitudeDegrees);
        assertEquals(40, after.position.get().latitudeDegrees);
        assertEquals(2, before.applications.get(0).instanceSpec.get().requested.cpuCount);
        assertEquals(4, after.applications.get(0).instanceSpec.get().requested.cpuCount);
        assertEquals(1, before.applications.size());
        assertEquals(2, after.applications.size());
        assertThrows(UnsupportedOperationException.class, () -> before.hosts.clear());
        assertThrows(UnsupportedOperationException.class, () -> before.applications.clear());
        assertThrows(UnsupportedOperationException.class, () -> before.applications.get(0).computeInstances.clear());
    }

    @Test void repeatedReadsDoNotAdvanceTimeAllocateOrChangeCounters() {
        ComputingAppliance node = node("readonly", "XML_examples/LPDS_16.xml", 30);
        Application app = attach(node, "app", 2, true);
        app.receivedData = 7000; app.incomingData = 2;
        PhysicalMachine host = node.iaas.machines.get(0);
        long time = Timed.getFireCount(), next = Timed.getNextFire();
        long freeMemory = host.freeCapacities.getRequiredMemory();
        double freeCompute = host.freeCapacities.getTotalProcessingPower();
        String vmList = node.iaas.listVMs().toString();
        for (int i = 0; i < 10; i++) {
            assertEquals(time, NodeStateReader.read(node).observedAtMs);
        }
        assertEquals(time, Timed.getFireCount());
        assertEquals(next, Timed.getNextFire());
        assertEquals(freeMemory, host.freeCapacities.getRequiredMemory());
        assertEquals(freeCompute, host.freeCapacities.getTotalProcessingPower());
        assertEquals(vmList, node.iaas.listVMs().toString());
        assertEquals(7000, app.receivedData);
        assertEquals(0, app.processedData);
        assertEquals(2, app.incomingData);
        assertTrue(app.utilisedVms.isEmpty());
        assertFalse(app.isSubscribed());
    }

    @Test void missingMetadataIsAbsentRatherThanFakeZeroCapacityOrPosition() {
        ComputingAppliance node = new ComputingAppliance(RESOURCES.resolve("XML_examples/LPDS_16.xml").toString(),
                "missing-metadata", null, 30);
        Application app = attach(node, "app", 2, true);
        app.instance = null;
        NodeStateSnapshot state = NodeStateReader.read(node);
        assertFalse(state.position.isPresent());
        assertFalse(state.broker.isPresent());
        assertFalse(state.applications.get(0).instanceSpec.isPresent());
        assertEquals(0, state.applications.get(0).remainingComputeWork.getAsDouble());
    }

    @Test void keepsUnusedReservationsSeparateFromFreeCapacity() throws Exception {
        ComputingAppliance node = node("reserve", "XML_examples/LPDS_16.xml", 30);
        Application app = attach(node, "app", 2, true);
        Timed.simulateUntil(100000);
        PhysicalMachine host = node.iaas.machines.get(0);
        double before = host.freeCapacities.getTotalProcessingPower();
        PhysicalMachine.ResourceAllocation reservation = host.allocateResources(app.instance.arc, true, 60000);
        assertNotNull(reservation);
        NodeStateSnapshot state = NodeStateReader.read(node);
        assertEquals(before - .002, state.hosts.get(0).free.totalProcessingPerMs, 1e-12);
        assertEquals(before, state.hosts.get(0).availableIncludingReservations.totalProcessingPerMs, 1e-12);
        assertTrue(reservation.isAvailable());
        assertTrue(state.applications.get(0).computeInstances.isEmpty());
        reservation.cancel();
        assertEquals(before, host.freeCapacities.getTotalProcessingPower(), 1e-12);
        assertEquals(before - .002, state.hosts.get(0).free.totalProcessingPerMs, 1e-12);
    }

    @Test void nativeVmAllocationIsNotReadyDuringStartupAndBrokerIsSeparate() throws Exception {
        ComputingAppliance node = node("startup", "XML_examples/LPDS_16.xml", 30);
        Application app = attach(node, "app", 2, true);
        Timed.simulateUntil(100000);
        VirtualMachine vm = node.iaas.machines.get(0).requestVM(app.instance.va, app.instance.arc,
                node.iaas.repositories.get(0), 1)[0];
        app.utilisedVms.add(new AppVm(vm));
        NodeStateSnapshot starting = NodeStateReader.read(node);
        assertTrue(starting.applications.get(0).computeInstances.get(0).allocated.isPresent());
        assertFalse(starting.applications.get(0).computeInstances.get(0).ready);
        assertEquals(0, starting.applications.get(0).computeInstances.get(0).hostIndex.getAsInt());
        Timed.simulateUntil(600000);
        NodeStateSnapshot ready = NodeStateReader.read(node);
        assertTrue(ready.applications.get(0).computeInstances.get(0).ready);
        assertFalse(starting.applications.get(0).computeInstances.get(0).ready);
        vm.switchoff(false);
        NodeStateSnapshot stopped = NodeStateReader.read(node);
        assertFalse(stopped.applications.get(0).computeInstances.get(0).allocated.isPresent());
        assertFalse(stopped.applications.get(0).computeInstances.get(0).ready);
        // A broker can be present without being counted as an application compute instance.
        node.broker = app.utilisedVms.remove(0);
        NodeStateSnapshot brokerOnly = NodeStateReader.read(node);
        assertTrue(brokerOnly.broker.isPresent());
        assertTrue(brokerOnly.applications.get(0).computeInstances.isEmpty());
    }

    @Test void observesRealTaskAssignmentAndCompletionWithoutConfusingTheStages() {
        ComputingAppliance node = node("work", "XML_examples/LPDS_16.xml", 30);
        // Prepare the native PM before exercising task assignment, not its boot policy.
        Timed.simulateUntil(100000);
        assertEquals(PhysicalMachine.State.RUNNING, node.iaas.machines.get(0).getState());
        Application app = application("app", 2, true);
        node.addApplication(app);
        app.receivedData = 5120;
        app.subscribeApplication();
        NodeStateSnapshot active = null;
        for (long time = 120000; time <= 1000000; time += 20000) {
            Timed.simulateUntil(time);
            NodeStateSnapshot state = NodeStateReader.read(node);
            if (state.runningTasks > 0) { active = state; break; }
        }
        assertNotNull(active, "The native application must actually start its task");
        assertEquals(0, active.queuedBytes);
        assertEquals(1, active.runningTasks);
        assertEquals(5120, active.runningTaskInputBytes);
        assertEquals(0, active.completedTaskBytes);
        assertTrue(active.applications.get(0).remainingComputeWork.getAsDouble() > 0);
        assertEquals(MobilityTaskMetrics.runningBytes(app), active.runningTaskInputBytes);
        assertTrue(active.broker.isPresent());
        assertEquals(app.utilisedVms.size(), active.applications.get(0).computeInstances.size());
        assertEquals(1, active.applications.get(0).computeInstances.stream().filter(vm -> vm.busy).count());
        Timed.simulateUntil(2000000);
        NodeStateSnapshot done = NodeStateReader.read(node);
        assertEquals(0, done.runningTasks);
        assertEquals(0, done.runningTaskInputBytes);
        assertEquals(1, done.completedTasks);
        assertEquals(5120, done.completedTaskBytes);
        assertEquals(5120, app.processedData);
        assertEquals(5120, active.runningTaskInputBytes, "Earlier snapshot must not change after completion");
    }

    @Test void rejectsInvalidQueueWithoutSilentlyClampingOrModifyingIt() {
        ComputingAppliance node = node("bad", "XML_examples/LPDS_16.xml", 30);
        Application app = attach(node, "app", 2, true);
        app.receivedData = 10; app.processedData = 11;
        assertThrows(IllegalArgumentException.class, () -> NodeStateReader.read(node));
        assertEquals(10, app.receivedData);
        assertEquals(11, app.processedData);
        assertThrows(IllegalArgumentException.class, () -> NodeStateReader.read(null));
        assertThrows(IllegalArgumentException.class, () -> NodeStateReader.read(new ComputingAppliance("partial")));
    }

    @Test void rejectsDuplicateApplicationsAndVmOwnershipInsteadOfDoubleCounting() {
        ComputingAppliance node = node("duplicates", "XML_examples/LPDS_16.xml", 30);
        Application a = attach(node, "app", 2, true);
        node.applications.add(a);
        assertThrows(IllegalArgumentException.class, () -> NodeStateReader.read(node));
        node.applications.remove(1);
        AppVm vm = new AppVm(new VirtualMachine(a.instance.va));
        a.utilisedVms.add(vm);
        a.utilisedVms.add(vm);
        assertThrows(IllegalArgumentException.class, () -> NodeStateReader.read(node));
    }

    @Test void rejectsAggregateOverflowInsteadOfReturningSmallOrNegativeDemand() {
        ComputingAppliance node = node("overflow", "XML_examples/LPDS_16.xml", 30);
        attach(node, "a", 2, true).receivedData = Long.MAX_VALUE;
        attach(node, "b", 2, true).receivedData = 1;
        assertThrows(ArithmeticException.class, () -> NodeStateReader.read(node));
    }

    private ComputingAppliance node(String name, String xml, long radiusKm) {
        return new ComputingAppliance(RESOURCES.resolve(xml).toString(), name, new GeoLocation(47.7, 16.6), radiusKm);
    }

    private Application attach(ComputingAppliance node, String name, int cpus, boolean access) {
        Application app = application(name, cpus, access);
        app.setComputingAppliance(node);
        node.applications.add(app);
        return app;
    }

    private Application application(String name, int cpus, boolean access) {
        Instance spec = new Instance(name + "-instance", new VirtualAppliance(name + "-image", 100, 0, false, 1024),
                new AlterableResourceConstraints(cpus, .001, cpus * 2 * GIB), 0);
        ApplicationStrategy noOffload = new ApplicationStrategy() {
            @Override public void findApplication(long bytes) { }
        };
        noOffload.activationRatio = Double.POSITIVE_INFINITY;
        noOffload.transferDivider = 2;
        return new Application(name, 60000, 5120, 480, access, noOffload, spec);
    }
}
