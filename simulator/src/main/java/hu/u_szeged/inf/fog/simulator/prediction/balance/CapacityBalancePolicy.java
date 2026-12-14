package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static hu.u_szeged.inf.fog.simulator.prediction.balance.BalanceInput.require;

import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Candidate;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Demand;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Placement;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.ApplicationState;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.ComputeInstanceState;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.HostState;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.Resources;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.List;
import java.util.OptionalDouble;
import java.util.Set;

/** S06: pure, deterministic greedy allocator. Plans never free or reserve real resources. */
public final class CapacityBalancePolicy {
    private CapacityBalancePolicy() { }

    public enum Reason {
        INPUT_UNCERTAIN, COMPUTE_BUDGET_LIMIT, MEMORY_BUDGET_LIMIT, WAITING_FOR_RELEASE,
        EXISTING_OVER_BUDGET, UNATTRIBUTED_PHYSICAL_RESERVATION, ADDITION_PENDING,
        RELEASE_PENDING, DEMAND_NOT_MET, NO_MARGINAL_GAIN,
        IDLE_CAPACITY_RECLAIMED, STARVATION_RECLAIM_PENDING, NO_RECLAIMABLE_CAPACITY
    }

    /**
     * Budget for managed compute, in native processing units/ms and memory bytes.
     * Unbacked commitments are executor promises not represented by ANY snapshot VM or
     * physical reservation. They remain charged; never include the same commitment twice.
     */
    public static final class Budget {
        public final double processingPerMs;
        public final long memoryBytes;
        public final double unbackedCommittedProcessingPerMs;
        public final long unbackedCommittedMemoryBytes;

        public Budget(double processingPerMs, long memoryBytes,
                double unbackedCommittedProcessingPerMs, long unbackedCommittedMemoryBytes) {
            require(Double.isFinite(processingPerMs) && processingPerMs >= 0 && memoryBytes >= 0
                    && Double.isFinite(unbackedCommittedProcessingPerMs) && unbackedCommittedProcessingPerMs >= 0
                    && unbackedCommittedMemoryBytes >= 0, "Invalid global budget");
            this.processingPerMs = processingPerMs;
            this.memoryBytes = memoryBytes;
            this.unbackedCommittedProcessingPerMs = unbackedCommittedProcessingPerMs;
            this.unbackedCommittedMemoryBytes = unbackedCommittedMemoryBytes;
        }
    }

    public static final class NodeAllocation {
        public final Demand demand;
        public final int requestedCapacity;
        public final int allocatedTarget;
        public final int reservedCapacity;
        public final int readyCapacity;
        public final List<Placement> additionalReservations;
        /** Idle instances only. Their budget/physical resources stay occupied until a later receipt. */
        public final List<Integer> proposedIdleReleaseIds;
        public final OptionalDouble estimatedPressureAtTarget;
        public final Set<Reason> reasons;

        private NodeAllocation(Entry e) {
            demand = e.demand;
            requestedCapacity = demand.requestedCapacity;
            allocatedTarget = e.target;
            reservedCapacity = demand.reservedCapacity;
            readyCapacity = demand.readyCapacity;
            if (demand.estimable) {
                Candidate c = demand.candidate(e.target);
                additionalReservations = c.additions;
                estimatedPressureAtTarget = OptionalDouble.of(c.pressure);
                List<Integer> released = new ArrayList<>();
                for (ComputeInstanceState vm : demand.input.node.applications.get(0).computeInstances) {
                    if (vm.allocated.isPresent() && !c.retainedInstanceIds.contains(vm.id)) { released.add(vm.id); }
                }
                proposedIdleReleaseIds = List.copyOf(released);
            } else {
                additionalReservations = List.of();
                proposedIdleReleaseIds = List.of();
                estimatedPressureAtTarget = OptionalDouble.empty();
            }
            reasons = Collections.unmodifiableSet(EnumSet.copyOf(e.reasons));
        }
    }

    public static final class Plan {
        public final String runId;
        public final long decisionMs;
        public final Budget budget;
        public final List<NodeAllocation> nodes;
        /** Existing plus planned additions; proposed releases have NOT been subtracted. */
        public final double chargedProcessingPerMs;
        public final long chargedMemoryBytes;
        public final double proposedAdditionalProcessingPerMs;
        public final long proposedAdditionalMemoryBytes;
        public final boolean existingBudgetExceeded;
        public final boolean commitmentsKnown;

        private Plan(List<Entry> entries, Budget budget, Totals totals, double addedCompute, long addedMemory) {
            runId = entries.get(0).demand.input.runId;
            decisionMs = entries.get(0).demand.input.decisionMs;
            this.budget = budget;
            List<NodeAllocation> allocations = new ArrayList<>();
            for (Entry entry : entries) { allocations.add(new NodeAllocation(entry)); }
            nodes = List.copyOf(allocations);
            chargedProcessingPerMs = totals.compute;
            chargedMemoryBytes = totals.memory;
            proposedAdditionalProcessingPerMs = addedCompute;
            proposedAdditionalMemoryBytes = addedMemory;
            existingBudgetExceeded = totals.exceeded;
            commitmentsKnown = totals.known;
        }
    }

    /**
     * Include every compute-hosting node, including cloud/offload recipients. Hosts must
     * be disjoint across node snapshots. The executor must revalidate this plan before use.
     * fairnessRound rotates equal-priority, zero-capacity queues; it is supplied by caller history.
     */
    public static Plan plan(List<Demand> demands, Budget budget, long fairnessRound) {
        require(!demands.isEmpty(), "No nodes in allocation scope");
        List<Entry> entries = new ArrayList<>();
        Set<String> ids = new HashSet<>();
        Demand first = demands.get(0);
        for (Demand demand : demands) {
            require(ids.add(demand.input.node.nodeId), "Duplicate node in allocation scope");
            require(demand.input.runId.equals(first.input.runId)
                    && demand.input.decisionMs == first.input.decisionMs, "Mixed run or decision time");
            entries.add(new Entry(demand));
        }
        entries.sort(Comparator.comparing(e -> e.demand.input.node.nodeId));
        int start = (int) Math.floorMod(fairnessRound, (long) entries.size());
        for (int i = 0; i < entries.size(); i++) { entries.get(i).fairRank = Math.floorMod(i - start, entries.size()); }
        Totals totals = commitments(entries, budget);
        double initialCompute = totals.compute;
        long initialMemory = totals.memory;
        double potentialReleaseCompute = 0;
        long potentialReleaseMemory = 0;
        for (Entry entry : entries) {
            if (!totals.known || entry.pendingAttribution) {
                entry.target = entry.demand.reservedCapacity;
                entry.reasons.add(Reason.INPUT_UNCERTAIN);
            }
            if (entry.target < entry.demand.reservedCapacity) {
                entry.reasons.add(Reason.RELEASE_PENDING);
                Candidate c = entry.demand.candidate(entry.target);
                for (ComputeInstanceState vm : entry.demand.input.node.applications.get(0).computeInstances) {
                    if (vm.allocated.isPresent() && !c.retainedInstanceIds.contains(vm.id)) {
                        potentialReleaseCompute += vm.allocated.get().totalProcessingPerMs;
                        potentialReleaseMemory = Math.addExact(potentialReleaseMemory, vm.allocated.get().memoryBytes);
                    }
                }
            }
        }
        if (totals.known && !totals.exceeded) {
            while (true) {
                Entry best = null;
                for (Entry entry : entries) {
                    if (!entry.needsMore() || !entry.usefulStep()) { continue; }
                    Placement p = entry.nextPlacement();
                    if (!fitsBudget(totals, p, budget)) { continue; }
                    if (best == null || compare(entry, best) < 0) { best = entry; }
                }
                if (best == null) { break; }
                Placement p = best.nextPlacement();
                totals.compute += p.processingPerMs;
                totals.memory = Math.addExact(totals.memory, p.memoryBytes);
                best.target++;
                best.reasons.add(Reason.ADDITION_PENDING);
            }
        }
        // A release remains a proposal. It never funds additions at this decision boundary.
        reclaimForWaitingQueue(entries, totals, budget, potentialReleaseCompute, potentialReleaseMemory);
        potentialReleaseCompute = 0;
        potentialReleaseMemory = 0;
        for (Entry entry : entries) {
            if (!entry.demand.estimable || entry.target >= entry.demand.reservedCapacity) { continue; }
            entry.reasons.add(Reason.RELEASE_PENDING);
            Candidate retained = entry.demand.candidate(entry.target);
            for (ComputeInstanceState vm : entry.demand.input.node.applications.get(0).computeInstances) {
                if (vm.allocated.isPresent() && !retained.retainedInstanceIds.contains(vm.id)) {
                    potentialReleaseCompute += vm.allocated.get().totalProcessingPerMs;
                    potentialReleaseMemory = Math.addExact(potentialReleaseMemory, vm.allocated.get().memoryBytes);
                }
            }
        }
        for (Entry entry : entries) {
            if (totals.exceeded) { entry.reasons.add(Reason.EXISTING_OVER_BUDGET); }
            if (entry.target < entry.demand.requestedCapacity) {
                entry.reasons.add(Reason.DEMAND_NOT_MET);
                if (!totals.known || !entry.demand.estimable || entry.pendingAttribution) {
                    entry.reasons.add(Reason.INPUT_UNCERTAIN); continue;
                }
                // This node deliberately lends idle capacity to an actual waiting queue.
                // Its original forecast request stays recorded, even though its target is lower.
                if (entry.reasons.contains(Reason.IDLE_CAPACITY_RECLAIMED)) { continue; }
                Placement p = entry.nextPlacement();
                if (!entry.usefulStep()) { entry.reasons.add(Reason.NO_MARGINAL_GAIN); }
                if (!NodeDemandEstimator.fits(Math.max(0, budget.processingPerMs - totals.compute), p.processingPerMs)) {
                    entry.reasons.add(Reason.COMPUTE_BUDGET_LIMIT);
                }
                if (totals.memory > budget.memoryBytes || p.memoryBytes > budget.memoryBytes - totals.memory) {
                    entry.reasons.add(Reason.MEMORY_BUDGET_LIMIT);
                }
                if ((potentialReleaseCompute > 0 || potentialReleaseMemory > 0)
                        && NodeDemandEstimator.fits(Math.max(0, budget.processingPerMs - totals.compute
                            + potentialReleaseCompute), p.processingPerMs)
                        && p.memoryBytes <= budget.memoryBytes - totals.memory + potentialReleaseMemory) {
                    entry.reasons.add(Reason.WAITING_FOR_RELEASE);
                }
            }
        }
        require(Double.isFinite(totals.compute), "Budget total overflow");
        return new Plan(entries, budget, totals, totals.compute - initialCompute, totals.memory - initialMemory);
    }

    /**
     * Reclaim only continuously observed, wholly idle nodes, to help the oldest real
     * queue with no reserved compute. Forecast-only pressure cannot evict other nodes.
     * Unknown forecasts are not changed to zero: this is an explicit budget-priority
     * override, recorded separately from local demand. Busy/starting VMs, incoming
     * transfers and predicted connection arrivals remain protected.
     */
    private static void reclaimForWaitingQueue(List<Entry> entries, Totals totals, Budget budget,
            double alreadyReleasingCompute, long alreadyReleasingMemory) {
        if (!totals.known || totals.exceeded) { return; }
        Entry waiting = entries.stream().filter(e -> e.demand.config.idleReclaimAfterMs > 0
                && e.needsMore() && e.target == 0 && e.demand.reservedCapacity == 0
                && e.demand.hasActualQueue()
                && elapsed(e.demand, e.demand.input.history.queueWithoutCapacitySinceMs,
                        e.demand.config.starvationWaitMs))
                .min(Comparator.comparingLong((Entry e) -> e.demand.input.history.queueWithoutCapacitySinceMs.getAsLong())
                        .thenComparingInt(e -> e.fairRank)).orElse(null);
        if (waiting == null) { return; }
        Placement wanted = waiting.nextPlacement();
        // Releasing other nodes cannot make a single oversized instance fit this budget.
        if (wanted.processingPerMs > budget.processingPerMs || wanted.memoryBytes > budget.memoryBytes) {
            waiting.reasons.add(Reason.NO_RECLAIMABLE_CAPACITY); return;
        }
        double futureCompute = Math.max(0, totals.compute - alreadyReleasingCompute);
        long futureMemory = totals.memory - alreadyReleasingMemory;
        if (fitsFuture(futureCompute, futureMemory, wanted, budget)) { return; }
        List<Entry> donors = new ArrayList<>();
        for (Entry donor : entries) {
            Demand d = donor.demand;
            if (donor == waiting || !d.estimable || donor.pendingAttribution || donor.target <= 0
                    || donor.target > d.reservedCapacity || d.config.idleReclaimAfterMs == 0
                    || d.expectedArrivals != 0 || d.input.node.queuedBytes != 0
                    || d.input.node.runningTasks != 0 || d.input.node.incomingTransfers != 0
                    || !elapsed(d, d.input.history.observedIdleSinceMs, d.config.idleReclaimAfterMs)
                    || !elapsed(d, d.input.history.lastCapacityChangeMs, d.config.cooldownMs)) { continue; }
            if (d.input.node.applications.get(0).computeInstances.stream()
                    .filter(v -> v.allocated.isPresent()).anyMatch(v -> !v.ready || v.busy || !v.state.equals("RUNNING"))) {
                continue;
            }
            // Pinned/draining candidates cannot be reclaimed through this path.
            if (d.candidates.stream().noneMatch(c -> c.capacity == 0)) { continue; }
            donors.add(donor);
        }
        donors.sort(Comparator.comparingLong((Entry e) -> e.demand.input.history.observedIdleSinceMs.getAsLong())
                .thenComparing(e -> e.demand.input.node.nodeId));
        // Plan tentatively, and commit only if enough eligible resources exist for one VM.
        java.util.Map<Entry, Integer> targets = new java.util.LinkedHashMap<>();
        outer: for (Entry donor : donors) {
            int target = donor.target;
            while (target > 0) {
                Candidate before = donor.demand.candidate(target);
                Candidate after = donor.demand.candidate(target - 1);
                for (ComputeInstanceState vm : donor.demand.input.node.applications.get(0).computeInstances) {
                    if (before.retainedInstanceIds.contains(vm.id) && !after.retainedInstanceIds.contains(vm.id)) {
                        futureCompute = Math.max(0, futureCompute - vm.allocated.orElseThrow().totalProcessingPerMs);
                        futureMemory -= vm.allocated.orElseThrow().memoryBytes;
                    }
                }
                targets.put(donor, --target);
                if (fitsFuture(futureCompute, futureMemory, wanted, budget)) { break outer; }
            }
        }
        if (!fitsFuture(futureCompute, futureMemory, wanted, budget)) {
            waiting.reasons.add(Reason.NO_RECLAIMABLE_CAPACITY); return;
        }
        targets.forEach((donor, target) -> {
            donor.target = target;
            donor.reasons.add(Reason.IDLE_CAPACITY_RECLAIMED);
        });
        waiting.reasons.add(Reason.STARVATION_RECLAIM_PENDING);
    }

    private static boolean elapsed(Demand d, java.util.OptionalLong since, long duration) {
        return since.isPresent() && d.input.decisionMs - since.getAsLong() >= duration;
    }

    private static boolean fitsFuture(double compute, long memory, Placement p, Budget budget) {
        return NodeDemandEstimator.fits(Math.max(0, budget.processingPerMs - compute), p.processingPerMs)
                && memory <= budget.memoryBytes && p.memoryBytes <= budget.memoryBytes - memory;
    }

    private static final class Entry {
        final Demand demand;
        int target;
        int fairRank;
        boolean pendingAttribution;
        final EnumSet<Reason> reasons = EnumSet.noneOf(Reason.class);

        Entry(Demand demand) {
            this.demand = demand;
            target = Math.min(demand.reservedCapacity, demand.requestedCapacity);
            if (!demand.estimable) { reasons.add(Reason.INPUT_UNCERTAIN); }
        }

        boolean needsMore() { return demand.estimable && !pendingAttribution && target < demand.requestedCapacity; }
        boolean usefulStep() { return tier() != 1 || gainPerCompute() > 0; }
        Placement nextPlacement() {
            require(target >= demand.reservedCapacity, "Expansion attempted before release");
            return demand.candidate(target + 1).additions.get(target - demand.reservedCapacity);
        }
        int tier() {
            if (target == 0 && demand.hasActualQueue()) { return 0; }
            return target < demand.workRequestedCapacity ? 1 : 2;
        }
        double pressure() { return demand.candidate(target).pressure; }
        double gainPerCompute() {
            double old = pressure(), next = demand.candidate(target + 1).pressure;
            double gain = Double.isInfinite(old) ? (Double.isFinite(next) ? Double.POSITIVE_INFINITY : 0)
                    : Math.max(0, old - next);
            return gain / nextPlacement().processingPerMs;
        }
        long waitingSince() {
            // Actual zero-capacity waiting takes precedence over an older forecast-only deficit.
            if (demand.hasActualQueue() && demand.input.history.queueWithoutCapacitySinceMs.isPresent()) {
                return demand.input.history.queueWithoutCapacitySinceMs.getAsLong();
            }
            return demand.input.history.unmetSinceMs.orElse(demand.input.decisionMs);
        }
    }

    private static int compare(Entry a, Entry b) {
        int c = Integer.compare(a.tier(), b.tier());
        if (c != 0) { return c; }
        if (a.tier() == 0) {
            c = Long.compare(a.waitingSince(), b.waitingSince());
            return c != 0 ? c : Integer.compare(a.fairRank, b.fairRank);
        }
        c = Double.compare(b.pressure(), a.pressure());
        if (c == 0) { c = Double.compare(b.gainPerCompute(), a.gainPerCompute()); }
        if (c == 0) { c = Long.compare(a.demand.earliestArrivalAtMs.orElse(Long.MAX_VALUE),
                b.demand.earliestArrivalAtMs.orElse(Long.MAX_VALUE)); }
        if (c == 0) { c = Long.compare(a.waitingSince(), b.waitingSince()); }
        return c != 0 ? c : a.demand.input.node.nodeId.compareTo(b.demand.input.node.nodeId);
    }

    private static final class Totals {
        double compute;
        long memory;
        boolean known = true;
        boolean exceeded;
    }

    private static Totals commitments(List<Entry> entries, Budget budget) {
        Totals total = new Totals();
        total.compute = budget.unbackedCommittedProcessingPerMs;
        total.memory = budget.unbackedCommittedMemoryBytes;
        // Costs without node/instance identities cannot prove that a new request is not a
        // duplicate. Hold globally until S07 maps these promises to observed reservations/VMs.
        if (total.compute > 0 || total.memory > 0) { total.known = false; }
        for (Entry entry : entries) {
            NodeStateSnapshot node = entry.demand.input.node;
            if (node.observedAtMs != entry.demand.input.decisionMs) { total.known = false; }
            for (ApplicationState app : node.applications) {
                for (ComputeInstanceState vm : app.computeInstances) {
                    if (vm.allocated.isPresent()) {
                        Resources r = vm.allocated.get();
                        NodeDemandEstimator.validResources(r, false);
                        total.compute += r.totalProcessingPerMs;
                        total.memory = Math.addExact(total.memory, r.memoryBytes);
                    } else if (vm.busy || vm.ready || !(vm.state.equals("SHUTDOWN") || vm.state.equals("DESTROYED"))) {
                        total.known = false;
                    }
                }
            }
            // These native reservations are not yet consumed by any VM. Count them once globally,
            // and do NOT subtract them again from host.free in the physical placement calculation.
            Set<Integer> indexes = new HashSet<>();
            for (HostState host : node.hosts) {
                require(indexes.add(host.index), "Duplicate host index");
                NodeDemandEstimator.validResources(host.availableIncludingReservations, true);
                NodeDemandEstimator.validResources(host.free, true);
                double held = host.availableIncludingReservations.totalProcessingPerMs - host.free.totalProcessingPerMs;
                long memory = host.availableIncludingReservations.memoryBytes - host.free.memoryBytes;
                require(NodeDemandEstimator.fits(host.availableIncludingReservations.totalProcessingPerMs,
                        host.free.totalProcessingPerMs) && memory >= 0, "Invalid physical reservation accounting");
                held = Math.max(0, held);
                if (held > 0 || memory > 0) {
                    entry.reasons.add(Reason.UNATTRIBUTED_PHYSICAL_RESERVATION);
                    entry.pendingAttribution = true;
                }
                total.compute += held;
                total.memory = Math.addExact(total.memory, memory);
            }
        }
        require(Double.isFinite(total.compute), "Budget total overflow");
        total.exceeded = !NodeDemandEstimator.fits(budget.processingPerMs, total.compute)
                || total.memory > budget.memoryBytes;
        return total;
    }

    private static boolean fitsBudget(Totals total, Placement placement, Budget budget) {
        return NodeDemandEstimator.fits(Math.max(0, budget.processingPerMs - total.compute), placement.processingPerMs)
                && total.memory <= budget.memoryBytes && placement.memoryBytes <= budget.memoryBytes - total.memory;
    }
}
