package hu.u_szeged.inf.fog.simulator.iot;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.PhysicalMachine;
import hu.mta.sztaki.lpds.cloud.simulator.io.*;
import hu.mta.sztaki.lpds.cloud.simulator.util.PowerTransitionGenerator;
import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.application.strategy.ApplicationStrategy;
import hu.u_szeged.inf.fog.simulator.iot.mobility.*;
import hu.u_szeged.inf.fog.simulator.iot.strategy.DeviceStrategy;
import java.util.*;

/** No training. Exercises real device code, clock, repositories and network transfers. */
public final class DeviceDrainBoundaryCheck {
    private static final long MINUTE = 60000;
    private static int groups;
    private static void check(boolean ok, String message) { if (!ok) throw new AssertionError(message); }
    private static void reset() { Timed.resetTimed(); Device.allDevices.clear(); Application.allApplications.clear(); SmartDevice.stuckData = 0; }
    private static PhysicalMachine machine(String name) throws Exception {
        var power = PowerTransitionGenerator.generateTransitions(.065, 1.475, 2, 1, 2);
        Repository disk = new Repository(4_294_967_296L, name, 3250, 3250, 3250, new HashMap<>(),
                power.get(PowerTransitionGenerator.PowerStateKind.storage), power.get(PowerTransitionGenerator.PowerStateKind.network));
        PhysicalMachine pm = new PhysicalMachine(2, .001, 2_147_483_648L, disk, 0, 0, power.get(PowerTransitionGenerator.PowerStateKind.host));
        disk.setState(NetworkNode.State.RUNNING);
        return pm;
    }
    private static MobilityStrategy still() {
        return new MobilityStrategy() {
            { startPosition = new GeoLocation(47, 19); }
            @Override public GeoLocation move(Device d) { return startPosition; }
        };
    }
    private static final class DrainDevice extends SmartDevice {
        DrainDevice(MobilityStrategy motion) throws Exception {
            super(0, 0, 0, MINUTE, motion, new DeviceStrategy() { @Override public void findApplication() { } }, machine("drain"), 50, false);
            startTime = stopTime = 0;
        }
        @Override protected void startMeter() { /* test owns the clock, no energy sampler */ }
        void begin() { subscribe(freq); }
    }
    private static final class Receiver extends Application {
        int wakes;
        Receiver(String name) {
            super(name, MINUTE, 100, 1, true, new ApplicationStrategy() { @Override public void findApplication(long bytes) { } }, null);
        }
        @Override public void subscribeApplication() { wakes++; subscribe(1000000000); }
        @Override public void tick(long fires) { }
    }
    private static final class Sender extends Device {
        Application credited;
        int callbacks;
        Sender() throws Exception { localMachine = machine("sender"); }
        @Override public void tick(long fires) { }
        @Override protected void uploadCompleted(StorageObject so, Application receiver, long time) { credited = receiver; callbacks++; }
        void send() throws Exception {
            var transfer = Device.class.getDeclaredMethod("realTransfer"); transfer.setAccessible(true); transfer.invoke(this);
        }
    }
    private static void lateDrainAndEmpty() throws Exception {
        reset(); DrainDevice d = new DrainDevice(still());
        StorageObject so = new StorageObject("pending", 2994, false); d.localMachine.localDisk.registerObject(so);
        d.setDrainDeadlineMillis(1440 * MINUTE); d.begin();
        Timed.simulateUntil(163 * MINUTE + 1);
        check(d.isSubscribed() && d.calculateStuckData() == 2994, "buffered device must survive beyond 101 ticks");
        check(SmartDevice.stuckData == 0, "not prematurely labelled stuck");
        d.localMachine.localDisk.deregisterObject(so); Timed.simulateUntil(164 * MINUTE + 1);
        check(!d.isSubscribed(), "empty buffer must finish immediately at next device tick"); groups++;
    }
    private static void deadlineAndLegacy() throws Exception {
        reset(); DrainDevice d = new DrainDevice(still());
        d.localMachine.localDisk.registerObject(new StorageObject("pending", 2994, false));
        d.setDrainDeadlineMillis(110 * MINUTE); d.begin(); Timed.simulateUntil(111 * MINUTE);
        check(!d.isSubscribed() && d.calculateStuckData() == 2994 && SmartDevice.stuckData == 2994, "deadline retains unuploaded bytes");
        reset(); d = new DrainDevice(still()); d.localMachine.localDisk.registerObject(new StorageObject("legacy", 77, false));
        d.begin(); Timed.simulateUntil(101 * MINUTE + 1);
        check(!d.isSubscribed() && SmartDevice.stuckData == 77, "unconfigured legacy behavior");
        for (long invalid : new long[] {-1, 0, Long.MAX_VALUE}) {
            boolean rejected = false; try { d.setDrainDeadlineMillis(invalid); } catch (IllegalArgumentException ex) { rejected = true; }
            check(rejected, "invalid deadline rejected");
        }
        // A short scenario-wide limit may precede the device's jittered stop time.
        // Accept that cap; the bounded caller will report incomplete generation/drain.
        d.stopTime = 500 * MINUTE;
        d.setDrainDeadlineMillis(499 * MINUTE);
        check(d.getDrainDeadlineMillis() == 499 * MINUTE, "absolute scenario cap is retained");
        groups++;
    }
    private static void handoverAndDeduplication() throws Exception {
        reset(); Sender d = new Sender(); Receiver a = new Receiver("original"), b = new Receiver("later");
        Repository target = machine("target").localDisk;
        d.localMachine.localDisk.addLatencies(target.getName(), 100);
        StorageObject so = new StorageObject("handover", 2000, false); d.localMachine.localDisk.registerObject(so);
        d.application = a; d.caRepository = target; d.send(); d.send();
        check(d.getUploadsInFlight() == 1, "same buffered object is not resent each tick");
        d.application = b; d.caRepository = null; d.application = null;
        Timed.simulateUntil(10000);
        check(a.receivedData == 2000 && b.receivedData == 0 && d.sentData == 2000, "credit original receiver after disconnect");
        check(d.credited == a && d.callbacks == 1 && a.wakes == 1, "original receiver is woken and observed exactly once");
        check(d.calculateStuckData() == 0 && d.getUploadsInFlight() == 0, "complete bytes removed exactly once"); groups++;
    }
    private static void cancellationAndRetry() throws Exception {
        reset(); Sender d = new Sender(); Receiver a = new Receiver("receiver");
        Repository target = machine("retry-target").localDisk;
        d.localMachine.localDisk.addLatencies(target.getName(), 1);
        StorageObject so = new StorageObject("slow-upload", 100000000, false); d.localMachine.localDisk.registerObject(so);
        d.application = a; d.caRepository = target; d.send(); Timed.simulateUntil(10);
        check(!d.localMachine.localDisk.outbws.underProcessing.isEmpty(), "real pending transfer");
        d.localMachine.localDisk.outbws.underProcessing.get(0).cancel(); Timed.simulateUntil(20);
        check(d.getUploadsInFlight() == 0 && d.calculateStuckData() == so.size && d.sentData == 0, "cancel keeps bytes for retry");
        d.send(); Timed.simulateUntil(100000);
        check(d.sentData == so.size && a.receivedData == so.size && d.callbacks == 1, "retry settles once"); groups++;
    }
    private static void actualSeedContinuation() throws Exception {
        reset(); String[] names={"Sopron_fog2","Szombathely_fog2","Gyor_fog1","Szeged_fog2","Pecs_fog2","Kecskemet_fog1","Miskolc_fog2","Debrecen_fog2","Gyongyos_fog1"};
        double[][] xy={{47.7,16.6},{47.2,16.6},{47.6,17.6},{46.2,20.1},{46,18.2},{46.8,19.7},{48.1,20.7},{47.5,21.6},{47.7,19.9}};
        List<RandomCityMotion.City> cities=new ArrayList<>(); for(int i=0;i<names.length;i++)cities.add(new RandomCityMotion.City(names[i],xy[i][0],xy[i][1],30000));
        RandomCityMotion motion = new RandomCityMotion(cities,1666301226L,4,20,27.78,RandomCityMotion.Style.BALANCED);
        GeoLocation stopped = motion.advance(581 * MINUTE);
        check(stopped.calculateDistance(new GeoLocation(47.122243767603116,17.88054853218426)) < .001, "actual failed position");
        for(int i=1;i<=62;i++) {
            GeoLocation p = motion.advance(MINUTE); boolean covered=false;
            for(RandomCityMotion.City city:cities) if(p.calculateDistance(new GeoLocation(city.lat,city.lon))<=city.radius) covered=true;
            check(covered == (i==62), "first next coverage occurs 62 minutes later");
        }
        groups++;
    }
    public static void main(String[] args) throws Exception {
        lateDrainAndEmpty(); deadlineAndLegacy(); handoverAndDeduplication(); cancellationAndRetry(); actualSeedContinuation();
        System.out.println("DEVICE_DRAIN_BOUNDARY_CHECK_PASS: " + groups + " regression groups; no training");
    }
}
