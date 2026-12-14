package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static hu.u_szeged.inf.fog.simulator.prediction.balance.BalanceFixtures.*;
import static org.junit.jupiter.api.Assertions.*;

import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicy.Budget;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicy.NodeAllocation;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicy.Plan;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicy.Reason;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Demand;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.*;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalInt;
import java.util.OptionalLong;
import java.util.Random;
import java.util.Set;
import org.junit.jupiter.api.Test;

class CapacityBalancePolicyTest {
    static Budget budget(double rate, long memory) { return new Budget(rate, memory, 0, 0); }
    static NodeAllocation get(Plan p, String id) {
        return p.nodes.stream().filter(n -> n.demand.input.node.nodeId.equals(id)).findFirst().orElseThrow();
    }

    @Test void limitedBudgetPrioritizesHigherNormalizedPressure() {
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1), demand("B", 40, 1)), budget(3, 300), 0);
        assertEquals(2, get(p, "A").allocatedTarget);
        assertEquals(1, get(p, "B").allocatedTarget);
        assertEquals(3, p.chargedProcessingPerMs);
        assertEquals(300, p.chargedMemoryBytes);
    }

    @Test void memoryIsAnIndependentConstraint() {
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1)), budget(10, 100), 0);
        assertEquals(1, get(p, "A").allocatedTarget);
        assertTrue(get(p, "A").reasons.contains(Reason.MEMORY_BUDGET_LIMIT));
        assertFalse(get(p, "A").reasons.contains(Reason.COMPUTE_BUDGET_LIMIT));
    }

    @Test void zeroCapacityActualQueueHasPriorityOverExtraCapacityElsewhere() {
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1), demand("B", 10, 0)), budget(2, 200), 0);
        assertEquals(1, get(p, "B").allocatedTarget);
        assertEquals(1, get(p, "A").allocatedTarget);
    }

    @Test void equalUnservedQueuesRotateWithoutDependingOnInputOrder() {
        List<Demand> ds = List.of(demand("A", 10, 0), demand("B", 10, 0), demand("C", 10, 0));
        for (int round = 0; round < 3; round++) {
            Plan p = CapacityBalancePolicy.plan(ds, budget(1, 100), round);
            assertEquals(1, get(p, String.valueOf((char) ('A' + round))).allocatedTarget);
            List<Demand> reversed = new ArrayList<>(ds); Collections.reverse(reversed);
            Plan q = CapacityBalancePolicy.plan(reversed, budget(1, 100), round);
            for (int i = 0; i < p.nodes.size(); i++) { assertEquals(p.nodes.get(i).allocatedTarget, q.nodes.get(i).allocatedTarget); }
        }
    }

    @Test void longerUnmetHistoryPrecedesRotation() {
        BalanceInput base = input(node("B", 10, 0), queue("B", 0), 0);
        Demand recent = NodeDemandEstimator.estimate(input(base.node, base.workload, List.of(), base.timing,
                new BalanceInput.History(OptionalLong.of(0), OptionalLong.of(0), OptionalLong.of(NOW - 1))), CONFIG);
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 10, 0), recent), budget(1, 100), 1);
        assertEquals(1, get(p, "A").allocatedTarget);
    }

    @Test void actualWorkPrecedesMobilityPreparation() {
        NodeStateSnapshot n = node("A", 0, 0);
        Demand preparation = NodeDemandEstimator.estimate(input(n, queue("A", 0), List.of(arrival(n, "D")),
                new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of()), oldHistory()), CONFIG);
        Plan p = CapacityBalancePolicy.plan(List.of(preparation, demand("B", 40, 1)), budget(2, 200), 0);
        assertEquals(0, get(p, "A").allocatedTarget);
        assertEquals(2, get(p, "B").allocatedTarget);
    }

    @Test void idleReleaseDoesNotFundAnotherNodeBeforeConfirmation() {
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1), demand("B", 0, 2)), budget(3, 300), 0);
        assertEquals(1, get(p, "A").allocatedTarget);
        assertTrue(get(p, "A").reasons.contains(Reason.WAITING_FOR_RELEASE));
        assertEquals(0, get(p, "B").allocatedTarget);
        assertEquals(List.of(0, 1), get(p, "B").proposedIdleReleaseIds);
        assertEquals(2, get(p, "B").reservedCapacity);
        assertEquals(3, p.chargedProcessingPerMs);
        Plan next = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1), demand("B", 0, 0)), budget(3, 300), 1);
        assertEquals(3, get(next, "A").allocatedTarget);
    }

    @Test void nativeUnconsumedReservationsAreChargedExactlyOnce() {
        NodeStateSnapshot n = node("B", app("B", 0, List.of()), List.of(new HostState(0, "RUNNING",
                resources(10, 1000), resources(8, 800), resources(9, 900))));
        Demand b = NodeDemandEstimator.estimate(input(n, queue("B", 0), 0), CONFIG);
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1), b), budget(2, 200), 0);
        assertEquals(1, get(p, "A").allocatedTarget);
        assertEquals(2, p.chargedProcessingPerMs);
        assertTrue(get(p, "B").reasons.contains(Reason.UNATTRIBUTED_PHYSICAL_RESERVATION));
        NodeStateSnapshot waiting = node("B", app("B", 40, List.of()), n.hosts);
        Demand waitingDemand = NodeDemandEstimator.estimate(input(waiting, queue("B", 0), 0), CONFIG);
        Plan ample = CapacityBalancePolicy.plan(List.of(waitingDemand), budget(10, 1000), 0);
        assertEquals(0, get(ample, "B").allocatedTarget, "Do not duplicate the unattributed pending request");
        assertTrue(get(ample, "B").reasons.contains(Reason.INPUT_UNCERTAIN));
    }

    @Test void unbackedExecutorPromisesRemainCharged() {
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1)), new Budget(3, 300, 2, 200), 0);
        assertEquals(1, get(p, "A").allocatedTarget);
        assertEquals(3, p.chargedProcessingPerMs);
        Plan ample = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1)), new Budget(10, 1000, 1, 100), 0);
        assertEquals(0, ample.proposedAdditionalProcessingPerMs);
        assertFalse(ample.commitmentsKnown, "Promise ownership must be resolved before another request");
    }

    @Test void existingOverBudgetIsReportedWithoutForceDeletingWork() {
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 3)), budget(1, 100), 0);
        assertTrue(p.existingBudgetExceeded);
        assertEquals(0, p.proposedAdditionalProcessingPerMs);
        assertEquals(3, get(p, "A").reservedCapacity);
        assertTrue(get(p, "A").reasons.contains(Reason.EXISTING_OVER_BUDGET));
    }

    @Test void unknownPendingCommitmentFreezesNewAllocationsEverywhere() {
        ComputeInstanceState unresolved = new ComputeInstanceState(0, "INITIAL_TR", false, false,
                Optional.empty(), OptionalInt.empty(), Optional.empty());
        NodeStateSnapshot n = node("B", app("B", 0, List.of(unresolved)), List.of(host(0, "RUNNING", 10, 10, 1000)));
        Demand b = NodeDemandEstimator.estimate(input(n, queue("B", 0), 0), CONFIG);
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1), b), budget(10, 1000), 0);
        assertFalse(p.commitmentsKnown);
        assertEquals(0, p.proposedAdditionalProcessingPerMs);
        assertEquals(1, get(p, "A").allocatedTarget);
    }

    @Test void staleNodeSnapshotCannotBeUsedToMakeGlobalBudgetAvailable() {
        NodeStateSnapshot n = node("B", 0, 2);
        NodeStateSnapshot stale = new NodeStateSnapshot(n.nodeId, NOW - 1, n.position, n.deviceCoverage, n.hosts,
                n.applications, n.broker);
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1),
                NodeDemandEstimator.estimate(input(stale, queue("B", 0), 0), CONFIG)), budget(10, 1000), 0);
        assertFalse(p.commitmentsKnown);
        assertEquals(0, p.proposedAdditionalProcessingPerMs);
    }

    @Test void unsupportedDemandIsHeldButItsKnownResourcesAreCounted() {
        NodeStateSnapshot n = node("B", 0, 1);
        NodeStateSnapshot multi = new NodeStateSnapshot(n.nodeId, NOW, n.position, n.deviceCoverage, n.hosts,
                List.of(n.applications.get(0), app("C", 0, List.of(ready(0)))), n.broker);
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 80, 1),
                NodeDemandEstimator.estimate(input(multi, queue("B", 0), 0), CONFIG)), budget(3, 300), 0);
        assertTrue(p.commitmentsKnown);
        assertEquals(3, p.chargedProcessingPerMs);
        assertEquals(1, get(p, "A").allocatedTarget);
    }

    @Test void budgetsUseActualDifferentInstanceRatesNotVmCounts() {
        NodeStateSnapshot n = node("B", 40, 1);
        Resources fast = new Resources(2, 1, 2, 200, false);
        ApplicationState b = new ApplicationState("B-app", true, Optional.of(new InstanceSpec("fast", fast)),
                40, 0, 0, 0, 0, 0, List.of(new ComputeInstanceState(0, "RUNNING", false, true,
                    Optional.of(fast), OptionalInt.of(0), Optional.empty())), new TaskSpec(10, 100, 10), 100, OptionalLong.of(NOW));
        Demand bd = NodeDemandEstimator.estimate(input(node("B", b, n.hosts), queue("B", 0), 0), config(100, 8));
        Plan p = CapacityBalancePolicy.plan(List.of(demand("A", 40, 1), bd), budget(4, 400), 0);
        assertEquals(2, get(p, "A").allocatedTarget);
        assertEquals(1, get(p, "B").allocatedTarget);
        assertEquals(4, p.chargedProcessingPerMs);
    }

    @Test void duplicateNodesMixedRunsAndInvalidBudgetsAreRejected() {
        Demand a = demand("A", 10, 0);
        assertThrows(IllegalArgumentException.class, () -> CapacityBalancePolicy.plan(List.of(a, a), budget(1, 100), 0));
        BalanceInput b = input(node("B", 0, 0), queue("B", 0), 0);
        Demand wrong = NodeDemandEstimator.estimate(new BalanceInput("other", NOW, b.node, b.workload,
                b.mobility, b.timing, b.history), CONFIG);
        assertThrows(IllegalArgumentException.class, () -> CapacityBalancePolicy.plan(List.of(a, wrong), budget(1, 100), 0));
        assertThrows(IllegalArgumentException.class, () -> budget(Double.NaN, 0));
        assertThrows(IllegalArgumentException.class, () -> budget(1, -1));
    }

    @Test void planOutputsAreImmutableAndIdenticalInputsDoNotAdvanceAccounting() {
        List<Demand> demands = List.of(demand("A", 80, 1), demand("B", 0, 2));
        Plan p = CapacityBalancePolicy.plan(demands, budget(4, 400), 0);
        Plan q = CapacityBalancePolicy.plan(demands, budget(4, 400), 0);
        assertEquals(p.chargedProcessingPerMs, q.chargedProcessingPerMs);
        assertEquals(get(p, "A").allocatedTarget, get(q, "A").allocatedTarget);
        assertEquals(1, demands.get(0).reservedCapacity);
        assertThrows(UnsupportedOperationException.class, () -> p.nodes.clear());
        assertThrows(UnsupportedOperationException.class, () -> p.nodes.get(0).reasons.clear());
    }

    @Test void boundedDeterministicCasesNeverCreateCapacityBeyondBudgetsOrPhysicalFit() {
        Random random = new Random(1042); // Test inputs only; policy never calls random.
        for (int scenario = 0; scenario < 100; scenario++) {
            List<Demand> demands = new ArrayList<>();
            int existing = 0;
            for (int i = 0; i < 4; i++) {
                int count = random.nextInt(3); existing += count;
                demands.add(demand("N" + i, random.nextInt(150), count));
            }
            int capacityBudget = existing + random.nextInt(5);
            Plan p = CapacityBalancePolicy.plan(demands, budget(capacityBudget, capacityBudget * 100L), scenario);
            assertTrue(p.chargedProcessingPerMs <= capacityBudget + 1e-10);
            assertTrue(p.chargedMemoryBytes <= capacityBudget * 100L);
            for (NodeAllocation n : p.nodes) {
                assertTrue(n.allocatedTarget <= n.requestedCapacity);
                assertTrue(n.additionalReservations.size() <= 8 - n.reservedCapacity);
                assertEquals(n.additionalReservations.size(), Math.max(0, n.allocatedTarget - n.reservedCapacity));
                assertTrue(n.additionalReservations.stream().mapToLong(x -> x.memoryBytes).sum()
                        <= n.demand.input.node.hosts.get(0).free.memoryBytes);
            }
        }
    }

    @Test void oneStepGreedyDoesNotSpendBudgetOnAPlateauAndReportsItsLimit() {
        Demand d = NodeDemandEstimator.estimate(input(node("A", 40, 2), queue("A", 0), 0), config(200, 8));
        assertEquals(4, d.requestedCapacity);
        Plan p = CapacityBalancePolicy.plan(List.of(d), budget(4, 400), 0);
        assertEquals(2, get(p, "A").allocatedTarget);
        assertTrue(get(p, "A").reasons.contains(Reason.NO_MARGINAL_GAIN));
        assertFalse(get(p, "A").reasons.contains(Reason.COMPUTE_BUDGET_LIMIT));
    }
}
