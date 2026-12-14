package hu.u_szeged.inf.fog.simulator.application;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.balance.BalanceInput;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicy;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityPlanGuard;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.OptionalLong;
import java.util.Set;

/** One simulator-thread owner for start, retain, reversible drain and native safe shutdown. */
public final class CapacityLifecycleExecutor {
    public enum Action { DRAIN_REQUESTED, DRAIN_CANCELLED, RELEASED }
    public static final class Event {
        public final long atMs;
        public final String decisionId, nodeId, applicationId;
        public final int instanceId;
        public final Action action;
        Event(String decisionId, Application app, AppVm vm, Action action) {
            atMs = Timed.getFireCount(); this.decisionId = decisionId;
            nodeId = app.computingAppliance.name; applicationId = app.name; instanceId = vm.id; this.action = action;
        }
    }
    private static final class Drain {
        final long since = Timed.getFireCount();
        final PhysicalMachine.ResourceAllocation allocation;
        Drain(AppVm vm) { allocation = vm.vm.getResourceAllocation(); }
    }
    private static final class Decision {
        final java.lang.ref.WeakReference<CapacityBalancePolicy.Plan> plan;
        final Set<String> terminal;
        Decision(CapacityBalancePolicy.Plan plan, Set<String> terminal) {
            this.plan = new java.lang.ref.WeakReference<>(plan); this.terminal = Set.copyOf(terminal);
        }
    }
    private final String runId;
    private final double processingBudget;
    private final long memoryBudget, drainGraceMs;
    private final Map<String, ComputingAppliance> nodes = new LinkedHashMap<>();
    private final Map<AppVm, Drain> drains = new LinkedHashMap<>();
    private final List<Event> events = new ArrayList<>();
    private final Map<String, Decision> decisions = new LinkedHashMap<>();
    private final CapacityStartExecutor starts;
    private boolean finished, failed;

    /** Explicit activation, before running events. Constructing no controller preserves legacy behavior. */
    public CapacityLifecycleExecutor(String runId, double processingBudget, long memoryBudget,
            long drainGraceMs, List<ComputingAppliance> allNodes) {
        if (drainGraceMs < 0) { throw new IllegalArgumentException("Negative drain grace"); }
        this.runId = runId; this.processingBudget = processingBudget;
        this.memoryBudget = memoryBudget; this.drainGraceMs = drainGraceMs;
        starts = new CapacityStartExecutor(runId, processingBudget, memoryBudget, allNodes, true);
        // Validate the entire scope before attaching any ownership gate.
        for (ComputingAppliance node : allNodes) {
            if (node.applications.size() != 1 || node.broker == null
                    || node.applications.get(0).capacityControl != null) {
                throw new IllegalArgumentException("Controlled mode requires one unowned application and broker per node");
            }
            if (!node.applications.get(0).utilisedVms.isEmpty()) {
                throw new IllegalArgumentException("Enable controlled mode before any compute VM is created");
            }
            nodes.put(node.name, node);
        }
        for (ComputingAppliance node : nodes.values()) {
            Application app = node.applications.get(0);
            app.capacityControl = this;
            // A stable native dispatch grid is required even before the first predicted arrival.
            app.subscribeApplication();
        }
    }

    boolean canDispatch(Application app, AppVm vm) {
        return !failed && !finished && !drains.containsKey(vm)
                && app.computingAppliance.broker.vm.getState() == VirtualMachine.State.RUNNING
                && vm.vm.getResourceAllocation() != null
                && vm.vm.getResourceAllocation().getHost().getState() == PhysicalMachine.State.RUNNING;
    }

    boolean mayStop(Application app) { return finished && app.capacityControl == this; }
    public boolean isFinished() { return finished; }
    public boolean hasFailed() { return failed; }
    public List<Event> events() { return List.copyOf(events); }
    public List<CapacityStartExecutor.Receipt> startReceipts() { return starts.receipts(); }
    public CapacityPlanGuard.Commitments commitments() { return starts.commitments(); }
    public Set<Integer> drainingInstanceIds(String nodeId) {
        ComputingAppliance node = nodes.get(nodeId);
        if (node == null) { throw new IllegalArgumentException("Unknown node"); }
        Set<Integer> result = new LinkedHashSet<>();
        for (AppVm vm : node.applications.get(0).utilisedVms) { if (drains.containsKey(vm)) { result.add(vm.id); } }
        return Set.copyOf(result);
    }

    /**
     * Reassessment assumes pending drains can be cancelled in this same transaction.
     * The selected plan excludes approved releases from its retained lanes. Every other
     * drain is cancelled before the simulator can dispatch another task. Starting VMs
     * still carry the real S07a estimates; this is not an optimistic readiness override.
     */
    public BalanceInput.Timing reassessmentTiming(String nodeId, long fullStartupDelayMs) {
        return starts.planningTiming(nodeId, OptionalLong.of(fullStartupDelayMs), Set.of());
    }

    public void checkHealthy() {
        if (failed) { throw new IllegalStateException("Capacity control failed; abort this run"); }
        for (CapacityStartExecutor.Receipt receipt : starts.receipts()) {
            if (receipt.stage == CapacityStartExecutor.Stage.FAILED_HELD
                    || receipt.stage == CapacityStartExecutor.Stage.FAILED_RELEASED
                    || receipt.stage == CapacityStartExecutor.Stage.HELD_UNAVAILABLE) {
                failed = true;
                throw new IllegalStateException("Native capacity failure " + receipt.requestId + ": "
                        + receipt.stage + " " + receipt.failure + "; held resources remain charged");
            }
        }
    }

    /**
     * terminalQuietNodes is allowed only after generation AND buffered uploads have ended.
     * Late inter-node transfers can revoke quiet status on the next step. Their bytes are
     * never deleted; a busy VM drains in place and cannot be switched off prematurely.
     */
    public void apply(String decisionId, CapacityBalancePolicy.Plan plan, Set<String> terminalQuietNodes) {
        if (finished) { throw new IllegalStateException("Controller already finished"); }
        checkHealthy();
        if (decisions.containsKey(decisionId)) {
            Decision old = decisions.get(decisionId);
            if (old.plan.get() != plan || !old.terminal.equals(terminalQuietNodes)) {
                throw new IllegalArgumentException("Decision already consumed");
            }
            return;
        }
        CapacityPlanGuard.validate(plan, runId, processingBudget, memoryBudget, nodes);
        if (!nodes.keySet().containsAll(terminalQuietNodes)) { throw new IllegalArgumentException("Unknown terminal node"); }
        for (String id : terminalQuietNodes) {
            Application app = nodes.get(id).applications.get(0);
            if (app.receivedData != app.processedData || app.incomingData != 0) {
                throw new IllegalArgumentException("Terminal drain has queued or incoming work");
            }
        }
        // Additions are charged against the original state. A proposed release cannot fund them.
        try {
            starts.start(decisionId, plan);
            checkHealthy();
            decisions.put(decisionId, new Decision(plan, terminalQuietNodes));
            for (CapacityBalancePolicy.NodeAllocation item : plan.nodes) {
                String nodeId = item.demand.input.node.nodeId;
                Application app = nodes.get(nodeId).applications.get(0);
                Set<Integer> approved = new LinkedHashSet<>(item.proposedIdleReleaseIds);
                if (terminalQuietNodes.contains(nodeId)) {
                    for (AppVm vm : app.utilisedVms) {
                        if (vm.vm.getResourceAllocation() != null) { approved.add(vm.id); }
                    }
                }
                for (AppVm vm : app.utilisedVms) {
                    if (!approved.contains(vm.id)) {
                        if (drains.remove(vm) != null) { events.add(new Event(decisionId, app, vm, Action.DRAIN_CANCELLED)); }
                        continue;
                    }
                    if (vm.vm.getResourceAllocation() == null) { drains.remove(vm); continue; }
                    Drain drain = drains.get(vm);
                    if (drain == null) {
                        drains.put(vm, new Drain(vm));
                        events.add(new Event(decisionId, app, vm, Action.DRAIN_REQUESTED));
                        continue; // At least one later decision must confirm any release, including zero grace.
                    }
                    if (vm.vm.getResourceAllocation() != drain.allocation) {
                        throw new IllegalStateException("Allocation changed while draining");
                    }
                    if (Timed.getFireCount() - drain.since < drainGraceMs || vm.isWorking || vm.runningTask != null
                            || vm.vm.getState() != VirtualMachine.State.RUNNING
                            || !vm.vm.underProcessing.isEmpty() || !vm.vm.toBeAdded.isEmpty()
                            || !vm.vm.toBeRemoved.isEmpty()) { continue; }
                    vm.workTime += Timed.getFireCount() - vm.runningPeriod;
                    vm.runningPeriod = Timed.getFireCount();
                    vm.vm.switchoff(false);
                    if (vm.vm.getResourceAllocation() != null) { throw new IllegalStateException("Native release did not finish"); }
                    drains.remove(vm);
                    events.add(new Event(decisionId, app, vm, Action.RELEASED));
                }
            }
        } catch (RuntimeException error) { failed = true; throw error; }
        catch (Exception error) { failed = true; throw new IllegalStateException("Safe capacity release failed", error); }
    }

    /** Permit native application/broker shutdown only when all producers and all work are settled. */
    public boolean finishIfSettled(boolean producersSettled) {
        checkHealthy();
        if (!producersSettled) { return false; }
        for (ComputingAppliance node : nodes.values()) {
            Application app = node.applications.get(0);
            if (app.receivedData != app.processedData || app.incomingData != 0
                    || app.utilisedVms.stream().anyMatch(v -> v.isWorking || v.vm.getResourceAllocation() != null)) { return false; }
        }
        CapacityPlanGuard.Commitments held = commitments();
        if (!held.known || held.processingPerMs != 0 || held.memoryBytes != 0) { return false; }
        finished = true;
        return true;
    }
}
