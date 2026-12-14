package hu.u_szeged.inf.fog.simulator.application;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine.ResourceAllocation;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.ConstantConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.io.NetworkNode;
import hu.mta.sztaki.lpds.cloud.simulator.io.Repository;
import hu.mta.sztaki.lpds.cloud.simulator.io.VirtualAppliance;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.balance.BalanceInput;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicy;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityPlanGuard;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Placement;
import java.util.ArrayList;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.OptionalInt;
import java.util.OptionalLong;
import java.util.Set;

/**
 * Native start boundary. The S07b lifecycle owner gates native auto-scaling before use.
 * Use only on the simulator thread. The four-argument constructor retains the S07a
 * new-instance-only contract; the lifecycle owner also enables safe shutdown reuse.
 * A batch reserves ALL additions before deploying any; proposed releases are never executed.
 */
public final class CapacityStartExecutor {
    public enum Stage { BUDGET_RESERVED, RESERVED, IMAGE_TRANSFER, STARTING, READY,
        FAILED_HELD, FAILED_RELEASED, RELEASED, HELD_UNAVAILABLE }

    public static final class Transition {
        public final long atMs;
        public final Stage stage;
        public final String nativeState;
        private Transition(Stage stage, String nativeState) {
            atMs = Timed.getFireCount(); this.stage = stage; this.nativeState = nativeState;
        }
    }

    /** Immutable receipt; an estimate never grants readiness or releases a budget reservation. */
    public static final class Receipt {
        public final String runId, decisionId, requestId, nodeId, applicationId;
        public final int hostIndex;
        public final OptionalInt instanceId;
        public final long requestedAtMs;
        public final double processingPerMs;
        public final long memoryBytes;
        public final Stage stage;
        public final boolean nativeAllocationHeld;
        public final OptionalLong startupAtMs, readyAtMs, estimatedReadyAtMs;
        /** Native appliance work / one allocated core, excluding image transfer and contention. */
        public final long idealBootProcessingMs;
        public final boolean estimateOverdue;
        public final String failure;
        public final List<Transition> transitions;

        private Receipt(Request r) {
            runId = r.runId; decisionId = r.decisionId; requestId = r.id;
            nodeId = r.node.name; applicationId = r.app.name; hostIndex = r.placement.hostIndex;
            instanceId = r.binding == null ? OptionalInt.empty() : OptionalInt.of(r.binding.id);
            requestedAtMs = r.requestedAt;
            processingPerMs = r.placement.processingPerMs; memoryBytes = r.placement.memoryBytes;
            stage = r.stage; nativeAllocationHeld = !r.retiredByRestart && r.vm != null
                    && r.vm.getResourceAllocation() != null
                    || r.reservation != null && r.reservation.isUnUsed() && !r.reservation.isCancelled();
            startupAtMs = r.startupAt; readyAtMs = r.readyAt; estimatedReadyAtMs = OptionalLong.of(r.estimatedReadyAt);
            idealBootProcessingMs = r.bootMs;
            estimateOverdue = r.readyAt.isPresent() ? r.readyAt.getAsLong() > r.estimatedReadyAt
                    : Timed.getFireCount() > r.estimatedReadyAt && nativeAllocationHeld;
            failure = r.failure; transitions = List.copyOf(r.transitions);
        }
    }

    private final String runId;
    private final double computeBudget;
    private final long memoryBudget;
    private final Map<String, ComputingAppliance> nodes = new LinkedHashMap<>();
    private final Map<String, List<PhysicalMachine>> topology = new LinkedHashMap<>();
    private final Map<String, List<Application>> applications = new LinkedHashMap<>();
    private final Map<String, Batch> batches = new LinkedHashMap<>();
    // Plans contain all node/forecast snapshots. Keep receipts, not every full input graph.
    // Plan has identity equality; a caller retaining one can still safely retry it.
    private final Map<CapacityBalancePolicy.Plan, String> consumedPlans = new java.util.WeakHashMap<>();
    private boolean executing;
    private final boolean reuseShutdown;

    public CapacityStartExecutor(String runId, double computeBudget, long memoryBudget,
            List<ComputingAppliance> allNodes) {
        this(runId, computeBudget, memoryBudget, allNodes, false);
    }

    CapacityStartExecutor(String runId, double computeBudget, long memoryBudget,
            List<ComputingAppliance> allNodes, boolean reuseShutdown) {
        this.reuseShutdown = reuseShutdown;
        require(runId != null && !runId.isBlank() && Double.isFinite(computeBudget)
                && computeBudget >= 0 && memoryBudget >= 0, "Invalid run/budget");
        this.runId = runId; this.computeBudget = computeBudget; this.memoryBudget = memoryBudget;
        for (ComputingAppliance node : allNodes) {
            require(node != null && nodes.putIfAbsent(node.name, node) == null, "Duplicate or missing node");
            topology.put(node.name, List.copyOf(node.iaas.machines));
            applications.put(node.name, List.copyOf(node.applications));
        }
        checkTopology();
    }

    /** Repeating the same ID with the same in-memory plan only reads its latest receipts. */
    public List<Receipt> start(String decisionId, CapacityBalancePolicy.Plan plan) {
        require(!executing, "Reentrant execution");
        require(decisionId != null && !decisionId.isBlank(), "Missing decision ID");
        checkTopology();
        Batch old = batches.get(decisionId);
        if (old != null) {
            require(old.plan.get() == plan, "Decision ID reused for a different plan");
            return receipts(decisionId);
        }
        require(!consumedPlans.containsKey(plan), "Plan already consumed with another ID");
        for (Receipt receipt : receipts()) {
            require(receipt.stage != Stage.FAILED_HELD && receipt.stage != Stage.HELD_UNAVAILABLE,
                    "Unresolved native allocation; reconcile before another start");
        }
        CapacityPlanGuard.validate(plan, runId, computeBudget, memoryBudget, nodes);
        List<Request> requests = new ArrayList<>();
        Map<Repository, Long> imageBytes = new IdentityHashMap<>();
        Set<AppVm> reused = java.util.Collections.newSetFromMap(new IdentityHashMap<>());
        for (CapacityBalancePolicy.NodeAllocation item : plan.nodes) {
            for (Placement placement : item.additionalReservations) {
                ComputingAppliance node = nodes.get(item.demand.input.node.nodeId);
                Request request = new Request(runId, decisionId, requests.size(), node,
                        node.applications.get(0), placement,
                        item.demand.input.timing.newInstanceDelayMs.orElseThrow(), reuseShutdown, reused);
                request.preflightImage();
                long totalImages = Math.addExact(imageBytes.getOrDefault(request.host.localDisk, 0L),
                        request.reused ? 0L : request.appliance.size);
                require(totalImages <= request.host.localDisk.getFreeStorageCapacity(), "Insufficient batch image storage");
                imageBytes.put(request.host.localDisk, totalImages);
                requests.add(request);
            }
        }
        // No simulated time can pass inside this call. Unbacked promises exist only in
        // this guarded transaction; after return each is native-backed or explicitly failed.
        Batch batch = new Batch(plan, requests);
        batches.put(decisionId, batch); consumedPlans.put(plan, decisionId);
        executing = true;
        try {
            boolean reserved = true;
            for (Request r : requests) {
                try {
                    r.reservation = r.host.allocateResources(r.requested, true, PhysicalMachine.defaultAllocLen);
                    if (r.reservation == null) { throw new IllegalStateException("Native strict allocation refused"); }
                    r.transition(Stage.RESERVED);
                } catch (Exception e) {
                    reserved = false; r.failure = describe(e); break;
                }
            }
            if (!reserved) {
                for (Request r : requests) { r.cancelUnused("Batch reservation failed"); }
            } else {
                boolean failed = false;
                for (Request r : requests) {
                    if (failed) { r.cancelUnused("Earlier start in this batch failed"); continue; }
                    if (r.reused) {
                        for (Batch prior : batches.values()) {
                            for (Request oldRequest : prior.requests) {
                                if (oldRequest != r && oldRequest.vm == r.vm && oldRequest.stage == Stage.RELEASED) {
                                    // Seal a released receipt only for this explicitly authorized new allocation.
                                    oldRequest.retiredByRestart = true;
                                }
                            }
                        }
                    }
                    r.deploy();
                    failed = !r.failure.isEmpty();
                }
            }
        } finally { executing = false; }
        return receipts(decisionId);
    }

    /** Charge native allocations and unused native reservations once, never target capacity. */
    public CapacityPlanGuard.Commitments commitments() {
        require(!executing, "Read commitments after the native transaction finishes");
        checkTopology();
        return CapacityPlanGuard.commitments(nodes);
    }

    public List<Receipt> receipts(String decisionId) {
        Batch batch = batches.get(decisionId);
        require(batch != null, "Unknown decision ID");
        List<Receipt> result = new ArrayList<>();
        for (Request r : batch.requests) { r.refresh(); result.add(new Receipt(r)); }
        return List.copyOf(result);
    }

    public List<Receipt> receipts() {
        List<Receipt> result = new ArrayList<>();
        for (String id : batches.keySet()) { result.addAll(receipts(id)); }
        return List.copyOf(result);
    }

    /**
     * Propagate explicit full-delay assumptions only while they are still in the future.
     * No invented total image/boot delay, no overdue estimate treated as actual readiness.
     * Untracked starting VMs deliberately have no estimate. S07b owns the draining IDs.
     */
    public BalanceInput.Timing planningTiming(String nodeId, OptionalLong newInstanceDelayMs,
            Set<Integer> drainingInstanceIds) {
        require(!executing && nodes.containsKey(nodeId), "Unknown node or active transaction");
        Map<Integer, Long> ready = new LinkedHashMap<>();
        for (Receipt r : receipts()) {
            if (r.nodeId.equals(nodeId) && (r.stage == Stage.IMAGE_TRANSFER || r.stage == Stage.STARTING)
                    && r.nativeAllocationHeld && r.estimatedReadyAtMs.getAsLong() > Timed.getFireCount()) {
                require(ready.put(r.instanceId.orElseThrow(), r.estimatedReadyAtMs.getAsLong()) == null,
                        "Duplicate native instance ID");
            }
        }
        return new BalanceInput.Timing(newInstanceDelayMs, ready, drainingInstanceIds);
    }

    private void checkTopology() {
        CapacityPlanGuard.checkScope(nodes);
        nodes.forEach((id, node) -> require(topology.get(id).equals(node.iaas.machines)
                && applications.get(id).equals(node.applications), "Native topology changed"));
    }

    private static final class Batch {
        final java.lang.ref.WeakReference<CapacityBalancePolicy.Plan> plan;
        final List<Request> requests;
        Batch(CapacityBalancePolicy.Plan plan, List<Request> requests) {
            this.plan = new java.lang.ref.WeakReference<>(plan); this.requests = List.copyOf(requests);
        }
    }

    private static final class Request implements VirtualMachine.StateChange {
        final String runId, decisionId, id;
        final ComputingAppliance node;
        final Application app;
        final PhysicalMachine host;
        final Repository source;
        final ConstantConstraints requested;
        final VirtualAppliance appliance;
        final Placement placement;
        final long requestedAt, estimatedReadyAt, bootMs;
        final List<Transition> transitions = new ArrayList<>();
        Stage stage;
        ResourceAllocation reservation;
        VirtualMachine vm;
        AppVm binding;
        OptionalLong startupAt = OptionalLong.empty(), readyAt = OptionalLong.empty();
        String failure = "";
        boolean deploying, terminal, retiredByRestart;
        final boolean reused;

        Request(String runId, String decisionId, int ordinal, ComputingAppliance node,
                Application app, Placement placement, long delay, boolean allowReuse, Set<AppVm> used) {
            this.runId = runId; this.decisionId = decisionId; this.id = decisionId + "/" + ordinal;
            this.node = node; this.app = app; this.placement = placement;
            host = node.iaas.machines.get(placement.hostIndex);
            require(!node.iaas.repositories.isEmpty(), "No appliance repository");
            source = node.iaas.repositories.get(0);
            require(app.instance.va != null, "No virtual appliance");
            requested = new ConstantConstraints(app.instance.arc);
            appliance = app.instance.va;
            if (allowReuse) {
                for (AppVm old : app.utilisedVms) {
                    if (!used.contains(old) && old.pm == host && !old.isWorking && old.runningTask == null
                            && old.vm.getState() == VirtualMachine.State.SHUTDOWN
                            && old.vm.getResourceAllocation() == null && old.vm.getVa() == appliance
                            && host.localDisk.lookup("VMDisk-of-" + old.vm.hashCode()) != null) {
                        binding = old; vm = old.vm; used.add(old); break;
                    }
                }
            }
            reused = binding != null;
            double boot = Math.ceil(appliance.getStartupProcessing() / requested.getRequiredProcessingPower());
            require(Double.isFinite(boot) && boot >= 0 && boot < Long.MAX_VALUE, "Invalid boot processing");
            bootMs = (long) boot;
            require(delay >= bootMs, "Full startup estimate is below native boot-processing minimum");
            requestedAt = Timed.getFireCount(); estimatedReadyAt = Math.addExact(requestedAt, delay);
            transition(Stage.BUDGET_RESERVED);
        }

        void preflightImage() {
            // This stage supports the project's local-disk compute appliances. Remote
            // background-network images need a separate contract, not guessed readiness.
            require(appliance.getBgNetworkLoad() == 0, "Remote-image startup is not supported yet");
            if (reused) { return; }
            require(source.lookup(appliance.id) == appliance, "Missing or different source appliance");
            require(host.localDisk.getFreeStorageCapacity() >= appliance.size, "Insufficient image storage");
            try { NetworkNode.checkConnectivity(source, host.localDisk); }
            catch (NetworkNode.NetworkException e) { throw new IllegalArgumentException("No image transfer path", e); }
        }

        void deploy() {
            deploying = true;
            try {
                if (!reused) {
                    vm = new VirtualMachine(appliance);
                    binding = new AppVm(vm); binding.pm = host;
                }
                // A failed native switchOn can retain an allocation even in DESTROYED state.
                // Attach FIRST so every held resource remains visible to NodeStateReader.
                if (!reused) {
                    require(app.utilisedVms.stream().noneMatch(v -> v.id == binding.id), "Duplicate native instance ID");
                    app.utilisedVms.add(binding);
                }
                vm.subscribeStateChange(this);
                if (reused) {
                    vm.switchOn(reservation, null);
                    binding.restartCounter++; binding.runningPeriod = Timed.getFireCount();
                } else { host.deployVM(vm, reservation, source); }
            }
            catch (Exception e) { failure = describe(e); }
            finally { deploying = false; }
            if (vm == null || vm.getResourceAllocation() == null) { cancelUnused("Native start did not bind resources"); }
            refresh();
        }

        void cancelUnused(String reason) {
            if (failure.isEmpty()) { failure = reason; }
            if (reservation != null && reservation.isUnUsed()) { host.cancelAllocation(reservation); }
            if (vm == null || vm.getResourceAllocation() == null) { transition(Stage.FAILED_RELEASED); }
            else { transition(Stage.FAILED_HELD); }
        }

        @Override public void stateChanged(VirtualMachine changed, VirtualMachine.State old, VirtualMachine.State next) {
            refresh();
        }

        void refresh() {
            if (vm == null || retiredByRestart) { return; }
            if (terminal) {
                if (vm.getResourceAllocation() != null) {
                    failure = "Native allocation changed outside this start request";
                    transition(Stage.FAILED_HELD);
                }
                return;
            }
            boolean held = vm.getResourceAllocation() != null;
            if (!held) {
                if (readyAt.isPresent()) { transition(Stage.RELEASED); }
                else {
                    if (failure.isEmpty()) { failure = "Native allocation released before readiness"; }
                    transition(Stage.FAILED_RELEASED);
                }
                terminal = true; vm.unsubscribeStateChange(this);
                return;
            }
            if (!failure.isEmpty()) { transition(Stage.FAILED_HELD); return; }
            if (vm.getResourceAllocation() != reservation) {
                failure = "Native allocation changed outside this start request";
                transition(Stage.FAILED_HELD); return;
            }
            switch (vm.getState()) {
                case INITIAL_TR: transition(Stage.IMAGE_TRANSFER); break;
                case STARTUP:
                    if (startupAt.isEmpty()) { startupAt = OptionalLong.of(Timed.getFireCount()); }
                    transition(Stage.STARTING); break;
                case RUNNING:
                    if (host.getState() == PhysicalMachine.State.RUNNING) {
                        if (readyAt.isEmpty()) { readyAt = OptionalLong.of(Timed.getFireCount()); }
                        transition(Stage.READY);
                    } else { transition(Stage.HELD_UNAVAILABLE); }
                    break;
                default:
                    if (!deploying) {
                        failure = "Unexpected allocated VM state: " + vm.getState();
                        transition(Stage.FAILED_HELD);
                    }
            }
        }

        void transition(Stage next) {
            if (stage != next) {
                stage = next;
                transitions.add(new Transition(next, vm == null ? "UNCREATED" : vm.getState().name()));
            }
        }
    }

    private static String describe(Exception e) { return e.getClass().getSimpleName() + ": " + e.getMessage(); }
    private static void require(boolean valid, String message) {
        if (!valid) { throw new IllegalArgumentException(message); }
    }
}
