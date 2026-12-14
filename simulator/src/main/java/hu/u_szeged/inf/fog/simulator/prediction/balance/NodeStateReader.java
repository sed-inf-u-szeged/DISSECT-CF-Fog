package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine.ResourceAllocation;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.ResourceConstraints;
import hu.u_szeged.inf.fog.simulator.application.AppVm;
import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.application.MobilityTaskMetrics;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.ApplicationState;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.ComputeInstanceState;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.Coverage;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.CoverageKind;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.HostState;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.InstanceSpec;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.Position;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.Resources;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.TaskSpec;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalInt;
import java.util.OptionalLong;
import java.util.Set;

/**
 * Reads initialized fog/cloud nodes on the simulation thread between events.
 * Does not advance time, allocate resources, subscribe listeners, or change queues.
 * The caller must not run this concurrently with simulator mutations.
 */
public final class NodeStateReader {
    private NodeStateReader() { }

    public static NodeStateSnapshot read(ComputingAppliance node) {
        require(node != null, "Missing node");
        require(node.name != null && !node.name.isBlank(), "Missing node ID");
        require(node.iaas != null && node.iaas.machines != null && node.applications != null,
                "Node is not initialized: " + node.name);
        long observedAt = Timed.getFireCount();
        List<HostState> hosts = new ArrayList<>();
        Map<PhysicalMachine, Integer> hostIndices = new IdentityHashMap<>();
        for (PhysicalMachine host : node.iaas.machines) {
            require(host != null && !hostIndices.containsKey(host), "Missing or repeated physical machine");
            int index = hosts.size();
            hostIndices.put(host, index);
            hosts.add(new HostState(index, host.getState().name(), resources(host.getCapacities()),
                    resources(host.freeCapacities), resources(host.availableCapacities)));
        }
        Set<VirtualMachine> seenVms = Collections.newSetFromMap(new IdentityHashMap<>());
        Optional<ComputeInstanceState> broker = node.broker == null ? Optional.empty()
                : Optional.of(instance(node.broker, hostIndices, seenVms));
        Set<String> applicationIds = new HashSet<>();
        List<ApplicationState> applications = new ArrayList<>();
        boolean acceptsDevices = false;
        for (Application app : node.applications) {
            require(app != null && app.computingAppliance == node, "Application does not belong to node");
            require(app.name != null && !app.name.isBlank() && applicationIds.add(app.name),
                    "Missing or repeated application ID");
            require(app.utilisedVms != null, "Missing application VM list");
            nonnegative(app.receivedData, "receivedData");
            nonnegative(app.processedData, "processedData");
            long queue = nonnegative(Math.subtractExact(app.receivedData, app.processedData), "queuedBytes");
            List<ComputeInstanceState> instances = new ArrayList<>();
            long running = 0, completed = 0;
            for (AppVm vm : app.utilisedVms) {
                ComputeInstanceState value = instance(vm, hostIndices, seenVms);
                instances.add(value);
                if (value.busy) { running = Math.addExact(running, 1); }
                completed = Math.addExact(completed, nonnegative(vm.taskCounter, "completedTasks"));
            }
            Optional<InstanceSpec> spec = app.instance == null || app.instance.arc == null
                    ? Optional.empty() : Optional.of(new InstanceSpec(app.instance.name, resources(app.instance.arc)));
            applications.add(new ApplicationState(app.name, app.serviceable, spec, queue, running,
                    nonnegative(MobilityTaskMetrics.runningBytes(app), "runningTaskInputBytes"), completed,
                    nonnegative(MobilityTaskMetrics.completedBytes(app), "completedTaskBytes"),
                    nonnegative(app.incomingData, "incomingTransfers"), instances,
                    new TaskSpec(MobilityTaskMetrics.maxTaskInputBytes(app),
                            MobilityTaskMetrics.fullTaskComputeWork(app),
                            MobilityTaskMetrics.computeWorkPerInputByte(app)),
                    MobilityTaskMetrics.dispatchIntervalMs(app), MobilityTaskMetrics.nextDispatchAtMs(app)));
            acceptsDevices |= app.serviceable;
        }
        Optional<Position> position = Optional.empty();
        if (node.geoLocation != null) {
            double lat = node.geoLocation.latitude, lon = node.geoLocation.longitude;
            require(Double.isFinite(lat) && Double.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180,
                    "Invalid geographic position");
            position = Optional.of(new Position(lat, lon));
        }
        Coverage coverage;
        if (!acceptsDevices) {
            coverage = new Coverage(CoverageKind.NOT_APPLICABLE, OptionalLong.empty());
        } else if (node.range == Integer.MAX_VALUE) {
            // ComputingAppliance uses this sentinel for an unbounded configured range.
            coverage = new Coverage(CoverageKind.UNBOUNDED, OptionalLong.empty());
        } else if (node.range > 0) {
            coverage = new Coverage(CoverageKind.FINITE, OptionalLong.of(Math.multiplyExact(node.range, 1000L)));
        } else {
            coverage = new Coverage(CoverageKind.UNKNOWN, OptionalLong.empty());
        }
        require(observedAt == Timed.getFireCount(), "Simulation time changed while reading state");
        return new NodeStateSnapshot(node.name, observedAt, position, coverage, hosts, applications, broker);
    }

    private static ComputeInstanceState instance(AppVm appVm, Map<PhysicalMachine, Integer> hostIndices,
            Set<VirtualMachine> seenVms) {
        require(appVm != null && appVm.vm != null, "Missing VM");
        require(seenVms.add(appVm.vm), "A VM is counted more than once in the node");
        VirtualMachine vm = appVm.vm;
        ResourceAllocation allocation = vm.getResourceAllocation();
        Optional<Resources> allocated = Optional.empty();
        OptionalInt hostIndex = OptionalInt.empty();
        boolean ready = false;
        if (allocation != null) {
            Integer index = hostIndices.get(allocation.getHost());
            require(index != null, "VM allocation belongs to another node");
            allocated = Optional.of(resources(allocation.allocated));
            hostIndex = OptionalInt.of(index);
            ready = vm.getState() == VirtualMachine.State.RUNNING
                    && allocation.getHost().getState() == PhysicalMachine.State.RUNNING;
        }
        return new ComputeInstanceState(appVm.id, vm.getState().name(), MobilityTaskMetrics.isRunning(appVm),
                ready, allocated, hostIndex, MobilityTaskMetrics.taskWork(appVm));
    }

    private static Resources resources(ResourceConstraints source) {
        require(source != null, "Missing resource constraints");
        double cpus = source.getRequiredCPUs(), perCore = source.getRequiredProcessingPower();
        double processing = source.getTotalProcessingPower();
        require(Double.isFinite(cpus) && cpus >= 0 && Double.isFinite(perCore) && perCore >= 0
                && Double.isFinite(processing) && processing >= 0, "Invalid resource constraints");
        return new Resources(cpus, perCore, processing, nonnegative(source.getRequiredMemory(), "memoryBytes"),
                source.isRequiredProcessingIsMinimum());
    }

    private static long nonnegative(long value, String field) {
        require(value >= 0, "Negative " + field);
        return value;
    }

    private static void require(boolean valid, String message) {
        if (!valid) { throw new IllegalArgumentException(message); }
    }
}
