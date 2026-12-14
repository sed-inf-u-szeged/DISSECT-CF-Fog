package hu.u_szeged.inf.fog.simulator.demo.simple;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.io.Repository;
import hu.mta.sztaki.lpds.cloud.simulator.util.PowerTransitionGenerator;
import hu.mta.sztaki.lpds.cloud.simulator.util.SeedSyncer;
import hu.u_szeged.inf.fog.simulator.application.*;
import hu.u_szeged.inf.fog.simulator.application.strategy.ApplicationStrategy;
import hu.u_szeged.inf.fog.simulator.demo.CityTopology;
import hu.u_szeged.inf.fog.simulator.iot.*;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.balance.*;
import hu.u_szeged.inf.fog.simulator.util.SimLogger;
import java.nio.file.*;
import java.util.*;

/** Full native settlement without ML workers: uses observed-queue fallback, not trained forecasts. */
public final class RandomCitySettlementCheck {
    private static final long STEP = 60000;
    private static final String RUN = "random-city-drain-regression";
    private static final class TestDevice extends SmartDevice {
        final int id;
        final MobilityScenarioConfig config;
        long measurements;
        TestDevice(int id, MobilityScenarioConfig config) throws Exception {
            super(2 * STEP, 2 * STEP + config.durationMillis(), 100, STEP,
                    config.movementForDevice(config.simulationLimitMillis(), id),
                    new MobilityPredictionSimulation.StableConnection(), machine(id), 50, false);
            this.id=id; this.config=config; setDrainDeadlineMillis(config.simulationLimitMillis());
        }
        @Override public void tick(long fires) {
            long now=Timed.getFireCount();
            if(now>=startTime && now<stopTime) fileSize=config.deviceWorkload().bytesAt(id,measurements++,config.seed());
            super.tick(fires);
        }
    }
    private static PhysicalMachine machine(int id) {
        var power=PowerTransitionGenerator.generateTransitions(.065,1.475,2,1,2);
        Repository disk=new Repository(4_294_967_296L,"drain-regression-device-"+id,3250,3250,3250,new HashMap<>(),
                power.get(PowerTransitionGenerator.PowerStateKind.storage),power.get(PowerTransitionGenerator.PowerStateKind.network));
        return new PhysicalMachine(2,.001,2_147_483_648L,disk,0,0,power.get(PowerTransitionGenerator.PowerStateKind.host));
    }
    private static ApplicationStrategy tracedStrategy(Object ledger) {
        try {
            var type=Class.forName(MobilityPredictionSimulation.class.getName()+"$TracedPliantStrategy");
            var ctor=type.getDeclaredConstructor(ledger.getClass()); ctor.setAccessible(true);
            return (ApplicationStrategy)ctor.newInstance(ledger);
        } catch (ReflectiveOperationException error) { throw new IllegalStateException(error); }
    }
    public static void main(String[] args) throws Exception {
        // A fresh JVM is required; this must not share static simulation state with another check.
        MobilityScenarioConfig config=MobilityScenarioConfig.load(Path.of(args[0]));
        CapacityControlConfig capacity=CapacityControlConfig.load(Path.of(args[1]));
        Path xml=Path.of(args[2]);
        SimLogger.setLogging(2,false); SeedSyncer.centralRnd.setSeed(config.seed());
        hu.u_szeged.inf.fog.simulator.prediction.PredictionConfigurator.PREDICTION_ENABLED=false;
        var ledgerType=Class.forName(MobilityPredictionSimulation.class.getName()+"$TransferLedger");
        var ledgerCtor=ledgerType.getDeclaredConstructor(java.io.BufferedWriter.class); ledgerCtor.setAccessible(true);
        Object ledger=ledgerCtor.newInstance(new java.io.BufferedWriter(new java.io.StringWriter()));
        List<ComputingAppliance> nodes=CityTopology.create(xml,xml.toAbsolutePath().getParent(),config.cityCoverageKm(),5120,480,
                () -> tracedStrategy(ledger));
        List<TestDevice> devices=new ArrayList<>();
        for(int id=0;id<10;id++)devices.add(new TestDevice(id,config));
        PredictiveCapacityController controller=new PredictiveCapacityController(RUN,capacity,nodes);
        long samplingEnd=devices.stream().mapToLong(d->d.stopTime+STEP).max().orElseThrow();
        CapacitySimulationLoop.simulate(STEP,samplingEnd,config.simulationLimitMillis(),(index,time)->{},ended->{
            boolean settled=ended && devices.stream().allMatch(d->!d.isSubscribed() && d.generatedData==MobilityDeviceMetrics.uploadCompletedBytes(d));
            controller.step(node->ForecastSnapshot.unavailable(ForecastSnapshot.Kind.QUEUED_BYTES,RUN,node,
                    ForecastSnapshot.Status.WARMING_UP,OptionalLong.of(Timed.getFireCount())),List.of(),ended,settled);
        });
        long generated=devices.stream().mapToLong(d->d.generatedData).sum();
        long uploaded=devices.stream().mapToLong(MobilityDeviceMetrics::uploadCompletedBytes).sum();
        long assigned=Application.allApplications.stream().mapToLong(a->a.processedData).sum();
        if(!controller.execution.isFinished() || Timed.getNextFire()!=-1 || generated!=uploaded || generated!=assigned
                || devices.stream().anyMatch(d->d.isSubscribed() || d.calculateStuckData()!=0 || d.getUploadsInFlight()!=0)
                || Application.allApplications.stream().anyMatch(a->a.receivedData!=a.processedData || a.incomingData!=0
                    || a.utilisedVms.stream().anyMatch(MobilityTaskMetrics::isRunning))) {
            throw new AssertionError("Native settlement failed at "+Timed.getFireCount()+" ms: generated="+generated
                    +", uploaded="+uploaded+", assigned="+assigned+", controlFinished="+controller.execution.isFinished());
        }
        System.out.println("NATIVE_RANDOM_CITY_SETTLEMENT_PASS devices=10 seed="+config.seed()+" generated="+generated
                +" uploaded="+uploaded+" assigned="+assigned+" final_ms="+Timed.getFireCount()
                +"; observed-queue fallback; no training or prediction workers");
    }
}
