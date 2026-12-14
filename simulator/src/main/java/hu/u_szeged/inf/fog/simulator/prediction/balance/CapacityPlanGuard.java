package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicy.Plan;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.*;
import java.util.Collections;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.Map;
import java.util.Set;

/** S07a preflight. Reads native state without advancing time or settling task progress. */
public final class CapacityPlanGuard {
    private CapacityPlanGuard() { }

    /** Compute commitments exclude allocated brokers; host free capacity already includes them. */
    public static final class Commitments {
        public final double processingPerMs;
        public final long memoryBytes;
        public final boolean known;
        private Commitments(double processing, long memory, boolean known) {
            this.processingPerMs = processing; this.memoryBytes = memory; this.known = known;
        }
    }

    /** All registered nodes, including cloud, and disjoint physical hosts are mandatory. */
    public static void checkScope(Map<String, ComputingAppliance> nodes) {
        require(!nodes.isEmpty() && nodes.size() == ComputingAppliance.allComputingAppliances.size(),
                "Node scope changed or incomplete");
        Set<ComputingAppliance> registered = Collections.newSetFromMap(new IdentityHashMap<>());
        registered.addAll(ComputingAppliance.allComputingAppliances);
        require(registered.size() == nodes.size(), "Duplicate registered node");
        Set<PhysicalMachine> hosts = Collections.newSetFromMap(new IdentityHashMap<>());
        nodes.forEach((id, node) -> {
            require(node != null && id.equals(node.name) && registered.remove(node), "Node identity changed");
            node.iaas.machines.forEach(host -> require(hosts.add(host), "Shared physical host"));
        });
        require(registered.isEmpty(), "Missing registered node");
    }

    public static Commitments commitments(Map<String, ComputingAppliance> nodes) {
        checkScope(nodes);
        double compute = 0; long memory = 0; boolean known = true;
        for (ComputingAppliance node : nodes.values()) {
            NodeStateSnapshot n = NodeStateReader.read(node);
            for (ApplicationState app : n.applications) {
                for (ComputeInstanceState vm : app.computeInstances) {
                    if (vm.allocated.isPresent()) {
                        Resources r = vm.allocated.get();
                        compute += r.totalProcessingPerMs; memory = Math.addExact(memory, r.memoryBytes);
                    } else if (vm.busy || vm.ready || !(vm.state.equals("SHUTDOWN") || vm.state.equals("DESTROYED"))) {
                        known = false;
                    }
                }
            }
            for (HostState host : n.hosts) {
                double held = host.availableIncludingReservations.totalProcessingPerMs - host.free.totalProcessingPerMs;
                long heldMemory = host.availableIncludingReservations.memoryBytes - host.free.memoryBytes;
                require(held >= -1e-12 && heldMemory >= 0, "Inconsistent native reservations");
                compute += Math.max(0, held); memory = Math.addExact(memory, heldMemory);
            }
        }
        require(Double.isFinite(compute), "Commitment overflow");
        return new Commitments(compute, memory, known);
    }

    /** A plan must be used at its original event boundary, before any state changes. */
    public static void validate(Plan plan, String runId, double computeBudget, long memoryBudget,
            Map<String, ComputingAppliance> nodes) {
        checkScope(nodes);
        require(plan != null && runId.equals(plan.runId) && plan.decisionMs == Timed.getFireCount(),
                "Wrong run or stale decision time");
        require(Double.compare(plan.budget.processingPerMs, computeBudget) == 0
                && plan.budget.memoryBytes == memoryBudget
                && plan.budget.unbackedCommittedProcessingPerMs == 0
                && plan.budget.unbackedCommittedMemoryBytes == 0, "Budget does not match executor");
        Set<String> seen = new HashSet<>();
        for (CapacityBalancePolicy.NodeAllocation item : plan.nodes) {
            NodeStateSnapshot before = item.demand.input.node;
            ComputingAppliance live = nodes.get(before.nodeId);
            require(live != null && seen.add(before.nodeId), "Plan node scope mismatch");
            require(sameState(before, NodeStateReader.read(live)), "State changed since planning: " + before.nodeId);
            for (NodeDemandEstimator.Placement placement : item.additionalReservations) {
                require(item.demand.estimable && before.applications.size() == 1, "Unsupported application plan");
                Resources spec = before.applications.get(0).instanceSpec.orElseThrow().requested;
                require(!spec.minimumProcessing && placement.hostIndex >= 0 && placement.hostIndex < before.hosts.size()
                        && Double.compare(spec.totalProcessingPerMs, placement.processingPerMs) == 0
                        && spec.memoryBytes == placement.memoryBytes, "Placement/spec mismatch");
            }
        }
        require(seen.equals(nodes.keySet()), "Plan omits registered nodes");
        if (plan.proposedAdditionalProcessingPerMs > 0 || plan.proposedAdditionalMemoryBytes > 0) {
            Commitments current = commitments(nodes);
            require(current.known && plan.commitmentsKnown && !plan.existingBudgetExceeded,
                    "Unknown or excessive existing commitments");
            require(fits(computeBudget, current.processingPerMs + plan.proposedAdditionalProcessingPerMs)
                    && Math.addExact(current.memoryBytes, plan.proposedAdditionalMemoryBytes) <= memoryBudget,
                    "Insufficient global budget");
        }
    }

    public static boolean fits(double budget, double amount) {
        return Double.isFinite(amount) && amount >= 0 && amount <= budget + 1e-12 * Math.max(1, budget);
    }

    private static boolean sameState(NodeStateSnapshot a, NodeStateSnapshot b) {
        if (!a.nodeId.equals(b.nodeId) || a.observedAtMs != b.observedAtMs
                || a.deviceCoverage.kind != b.deviceCoverage.kind
                || !a.deviceCoverage.radiusMeters.equals(b.deviceCoverage.radiusMeters)
                || a.position.isPresent() != b.position.isPresent()
                || a.hosts.size() != b.hosts.size() || a.applications.size() != b.applications.size()
                || a.broker.isPresent() != b.broker.isPresent()) { return false; }
        if (a.position.isPresent() && (a.position.get().latitudeDegrees != b.position.get().latitudeDegrees
                || a.position.get().longitudeDegrees != b.position.get().longitudeDegrees)) { return false; }
        if (a.broker.isPresent() && !sameVm(a.broker.get(), b.broker.get())) { return false; }
        for (int i = 0; i < a.hosts.size(); i++) {
            HostState x = a.hosts.get(i), y = b.hosts.get(i);
            if (x.index != y.index || !x.state.equals(y.state) || !sameResources(x.total, y.total)
                    || !sameResources(x.free, y.free)
                    || !sameResources(x.availableIncludingReservations, y.availableIncludingReservations)) { return false; }
        }
        for (int i = 0; i < a.applications.size(); i++) {
            ApplicationState x = a.applications.get(i), y = b.applications.get(i);
            if (!x.applicationId.equals(y.applicationId) || x.acceptsDeviceData != y.acceptsDeviceData
                    || x.queuedBytes != y.queuedBytes || x.runningTasks != y.runningTasks
                    || x.runningTaskInputBytes != y.runningTaskInputBytes || x.completedTasks != y.completedTasks
                    || x.completedTaskBytes != y.completedTaskBytes || x.incomingTransfers != y.incomingTransfers
                    || x.dispatchIntervalMs != y.dispatchIntervalMs || !x.nextDispatchAtMs.equals(y.nextDispatchAtMs)
                    || x.taskSpec.maxInputBytes != y.taskSpec.maxInputBytes
                    || x.taskSpec.fullBatchComputeWork != y.taskSpec.fullBatchComputeWork
                    || x.taskSpec.computeWorkPerInputByte != y.taskSpec.computeWorkPerInputByte
                    || x.instanceSpec.isPresent() != y.instanceSpec.isPresent()
                    || x.computeInstances.size() != y.computeInstances.size()) { return false; }
            if (x.instanceSpec.isPresent() && (!x.instanceSpec.get().name.equals(y.instanceSpec.get().name)
                    || !sameResources(x.instanceSpec.get().requested, y.instanceSpec.get().requested))) { return false; }
            for (int j = 0; j < x.computeInstances.size(); j++) {
                if (!sameVm(x.computeInstances.get(j), y.computeInstances.get(j))) { return false; }
            }
        }
        return true;
    }

    private static boolean sameVm(ComputeInstanceState a, ComputeInstanceState b) {
        if (a.id != b.id || !a.state.equals(b.state) || a.busy != b.busy || a.ready != b.ready
                || !a.hostIndex.equals(b.hostIndex) || a.allocated.isPresent() != b.allocated.isPresent()
                || a.taskWork.isPresent() != b.taskWork.isPresent()) { return false; }
        if (a.allocated.isPresent() && !sameResources(a.allocated.get(), b.allocated.get())) { return false; }
        if (a.taskWork.isPresent()) {
            var x = a.taskWork.get(); var y = b.taskWork.get();
            return x.inputBytes == y.inputBytes && x.startedAtMs == y.startedAtMs
                    && x.initialComputeWork == y.initialComputeWork && x.remainingComputeWork == y.remainingComputeWork
                    && x.accountedAtMs.equals(y.accountedAtMs) && x.registered == y.registered;
        }
        return true;
    }

    private static boolean sameResources(Resources a, Resources b) {
        return a.cpuCount == b.cpuCount && a.processingPerCorePerMs == b.processingPerCorePerMs
                && a.totalProcessingPerMs == b.totalProcessingPerMs && a.memoryBytes == b.memoryBytes
                && a.minimumProcessing == b.minimumProcessing;
    }

    private static void require(boolean valid, String message) {
        if (!valid) { throw new IllegalArgumentException(message); }
    }
}
