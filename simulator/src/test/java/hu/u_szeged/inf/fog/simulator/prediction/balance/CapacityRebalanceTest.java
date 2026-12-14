package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static hu.u_szeged.inf.fog.simulator.prediction.balance.BalanceFixtures.*;
import static hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicyTest.*;
import static org.junit.jupiter.api.Assertions.*;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityBalancePolicy.*;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeDemandEstimator.Demand;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class CapacityRebalanceTest {
    static final BalanceInput.Config FAIR = new BalanceInput.Config(400, 60000, 1000, 1000, 8, 10000, 300000, 120000);
    static BalanceInput.History history(long idle, long waiting) {
        return new BalanceInput.History(OptionalLong.empty(), OptionalLong.of(0), OptionalLong.of(0),
                idle < 0 ? OptionalLong.empty() : OptionalLong.of(idle),
                waiting < 0 ? OptionalLong.empty() : OptionalLong.of(waiting));
    }
    static Demand make(NodeStateSnapshot n, ForecastSnapshot f, BalanceInput.History h,
            List<MobilityForecastAdapter.Result> mobility) {
        return NodeDemandEstimator.estimate(input(n, f, mobility,
                new BalanceInput.Timing(OptionalLong.of(0), Map.of(), Set.of()), h), FAIR);
    }
    static Demand waiter(String id, long since) { return make(node(id, 40, 0), queue(id, 0), history(-1, since), List.of()); }
    static Demand donor(String id, int count) { return make(node(id, 0, count), queue(id, 100), history(0, -1), List.of()); }
    static Plan plan(Demand... ds) { return CapacityBalancePolicy.plan(List.of(ds), budget(2, 200), 0); }

    @Test void actualQueueCanReclaimIdleCapacityRetainedForPositiveForecast() {
        Plan p = plan(waiter("Sopron", 0), donor("Gyor", 2));
        assertEquals(1, get(p,"Gyor").allocatedTarget);
        assertTrue(get(p,"Gyor").requestedCapacity > get(p,"Gyor").allocatedTarget);
        assertEquals(List.of(1), get(p,"Gyor").proposedIdleReleaseIds);
        assertTrue(get(p,"Gyor").reasons.contains(Reason.IDLE_CAPACITY_RECLAIMED));
        assertTrue(get(p,"Sopron").reasons.contains(Reason.STARVATION_RECLAIM_PENDING));
    }
    @Test void proposedReleaseNeverFundsSameStepAddition() {
        Plan p = plan(waiter("Sopron",0), donor("Gyor",2));
        assertEquals(0,p.proposedAdditionalProcessingPerMs);
        assertEquals(2,p.chargedProcessingPerMs); assertEquals(200,p.chargedMemoryBytes);
        assertEquals(0,get(p,"Sopron").allocatedTarget);
        assertTrue(get(p,"Sopron").reasons.contains(Reason.WAITING_FOR_RELEASE));
    }
    @Test void freedBudgetGoesToActualQueueBeforeDonorForecast() {
        Plan p = plan(waiter("Sopron",0),donor("Gyor",1));
        assertEquals(1,get(p,"Sopron").allocatedTarget); assertEquals(1,get(p,"Gyor").allocatedTarget);
        assertEquals(1,p.proposedAdditionalProcessingPerMs); assertEquals(2,p.chargedProcessingPerMs);
    }
    @Test void freeCapacityUsesRealQueueWaitRatherThanOlderForecastDeficit() {
        Demand recent=make(node("A",40,0),queue("A",0),
                new BalanceInput.History(OptionalLong.empty(),OptionalLong.of(0),OptionalLong.of(0),
                    OptionalLong.empty(),OptionalLong.of(NOW-120000)),List.of());
        Demand older=make(node("B",40,0),queue("B",0),
                new BalanceInput.History(OptionalLong.empty(),OptionalLong.of(0),OptionalLong.of(NOW-300000),
                    OptionalLong.empty(),OptionalLong.of(NOW-300000)),List.of());
        Plan p=CapacityBalancePolicy.plan(List.of(recent,older),budget(1,100),0);
        assertEquals(0,get(p,"A").allocatedTarget);assertEquals(1,get(p,"B").allocatedTarget);
    }
    @Test void pendingDrainDecisionRepeatsUntilObservedRelease() {
        Plan a=plan(waiter("Sopron",0),donor("Gyor",2));
        Plan b=CapacityBalancePolicy.plan(List.of(donor("Gyor",2),waiter("Sopron",0)),budget(2,200),77);
        assertEquals(get(a,"Gyor").proposedIdleReleaseIds,get(b,"Gyor").proposedIdleReleaseIds);
    }
    @Test void warmupUnknownIsRetainedWithoutContentionButCanLendUnderPressure() {
        ForecastSnapshot f=ForecastSnapshot.unavailable(ForecastSnapshot.Kind.QUEUED_BYTES,RUN,"Gyor",
                ForecastSnapshot.Status.WARMING_UP,OptionalLong.of(NOW));
        Demand d=make(node("Gyor",0,2),f,history(0,-1),List.of());
        assertEquals(2,plan(d).nodes.get(0).allocatedTarget);
        assertEquals(1,get(plan(d,waiter("Sopron",0)),"Gyor").allocatedTarget);
        assertEquals(ForecastSnapshot.Status.WARMING_UP,d.workload.status);
    }
    @Test void forecastOnlyPressureCannotEvictIdleCapacity() {
        Demand predicted=make(node("Sopron",0,0),queue("Sopron",100),history(-1,0),List.of());
        assertEquals(2,get(plan(predicted,donor("Gyor",2)),"Gyor").allocatedTarget);
    }
    @Test void shortQueueWaitDoesNotCauseChurn() {
        assertEquals(2,get(plan(waiter("Sopron",NOW-119999),donor("Gyor",2)),"Gyor").allocatedTarget);
    }
    @Test void shortIdlePeriodDoesNotDonate() {
        Demand d=make(node("Gyor",0,2),queue("Gyor",100),history(NOW-299999,-1),List.of());
        assertEquals(2,get(plan(waiter("Sopron",0),d),"Gyor").allocatedTarget);
    }
    @Test void missingIdleHistoryDoesNotDonate() {
        Demand d=make(node("Gyor",0,2),queue("Gyor",100),history(-1,-1),List.of());
        assertEquals(2,get(plan(waiter("Sopron",0),d),"Gyor").allocatedTarget);
    }
    @Test void cooldownProtectsNewlyChangedCapacity() {
        BalanceInput.History h=new BalanceInput.History(OptionalLong.empty(),OptionalLong.of(NOW-999),
                OptionalLong.empty(),OptionalLong.of(0),OptionalLong.empty());
        Demand d=make(node("Gyor",0,2),queue("Gyor",100),h,List.of());
        assertEquals(2,get(plan(waiter("Sopron",0),d),"Gyor").allocatedTarget);
    }
    @Test void arrivalPreparationIsProtected() {
        NodeStateSnapshot n=node("Gyor",0,2);
        Demand d=make(n,queue("Gyor",100),history(0,-1),List.of(arrival(n,"device")));
        assertEquals(2,get(plan(waiter("Sopron",0),d),"Gyor").allocatedTarget);
    }
    @Test void nonemptyDonorQueueIsProtectedEvenWithOldIdleTimestamp() {
        Demand d=make(node("Gyor",1,2),queue("Gyor",100),history(0,-1),List.of());
        assertEquals(2,get(plan(waiter("Sopron",0),d),"Gyor").allocatedTarget);
    }
    @Test void incomingTransfersAreProtected() {
        NodeStateSnapshot n=node("Gyor",0,2);ApplicationState a=n.applications.get(0);
        ApplicationState incoming=new ApplicationState(a.applicationId,a.acceptsDeviceData,a.instanceSpec,0,
                0,0,0,0,1,a.computeInstances,a.taskSpec,a.dispatchIntervalMs,a.nextDispatchAtMs);
        Demand d=make(node("Gyor",incoming,n.hosts),queue("Gyor",100),history(0,-1),List.of());
        assertEquals(2,get(plan(waiter("Sopron",0),d),"Gyor").allocatedTarget);
    }
    @Test void startupReservationCannotBeReclaimed() {
        NodeStateSnapshot n=node("Gyor",app("Gyor",0,List.of(starting(0),ready(1))),
                List.of(host(0,"RUNNING",10,7.9,790)));
        Demand d=NodeDemandEstimator.estimate(input(n,queue("Gyor",100),List.of(),
                new BalanceInput.Timing(OptionalLong.of(0),Map.of(0,NOW+1000),Set.of()),history(0,-1)),FAIR);
        assertEquals(2,get(plan(waiter("Sopron",0),d),"Gyor").allocatedTarget);
    }
    @Test void oversizedWaitingInstanceDoesNotCausePointlessReleases() {
        Plan p=CapacityBalancePolicy.plan(List.of(waiter("Sopron",0),donor("Gyor",2)),budget(.5,50),0);
        assertTrue(p.existingBudgetExceeded);assertEquals(2,get(p,"Gyor").allocatedTarget);
    }
    @Test void unknownGlobalCommitmentPreventsReclamation() {
        Plan p=CapacityBalancePolicy.plan(List.of(waiter("Sopron",0),donor("Gyor",2)),new Budget(3,300,1,100),0);
        assertFalse(p.commitmentsKnown);assertEquals(2,get(p,"Gyor").allocatedTarget);
    }
    @Test void independentlyConstrainedMemoryCanTriggerReclamation() {
        Plan p=CapacityBalancePolicy.plan(List.of(waiter("Sopron",0),donor("Gyor",2)),budget(20,200),0);
        assertEquals(1,get(p,"Gyor").allocatedTarget);assertEquals(200,p.chargedMemoryBytes);
    }
    @Test void legacyConfigurationKeepsOriginalPolicy() {
        Demand legacy=NodeDemandEstimator.estimate(input(node("Gyor",0,2),queue("Gyor",100),List.of(),
                new BalanceInput.Timing(OptionalLong.of(0),Map.of(),Set.of()),history(0,-1)),CONFIG);
        assertEquals(2,get(plan(waiter("Sopron",0),legacy),"Gyor").allocatedTarget);
    }
    @Test void noDonorMeansExplicitWaitingReasonNotForcedRelease() {
        Demand occupied=make(node("Gyor",40,2),queue("Gyor",100),history(0,-1),List.of());
        Plan p=plan(waiter("Sopron",0),occupied);
        assertTrue(get(p,"Sopron").reasons.contains(Reason.NO_RECLAIMABLE_CAPACITY));
        assertTrue(get(p,"Gyor").proposedIdleReleaseIds.isEmpty());
    }
    @Test void historyCannotContainFutureReclamationEvidence() {
        assertThrows(IllegalArgumentException.class,()->input(node("Sopron",0,0),queue("Sopron",0),List.of(),
                new BalanceInput.Timing(OptionalLong.of(0),Map.of(),Set.of()),history(NOW+1,-1)));
    }
}
