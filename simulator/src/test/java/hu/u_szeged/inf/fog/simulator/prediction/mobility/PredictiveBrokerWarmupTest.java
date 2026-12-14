package hu.u_szeged.inf.fog.simulator.prediction.mobility;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.DeferredEvent;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.AlterableResourceConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.io.VirtualAppliance;
import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.application.strategy.RuntimeAwareApplicationStrategy;
import hu.u_szeged.inf.fog.simulator.iot.Device;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.provider.Instance;
import hu.u_szeged.inf.fog.simulator.util.SimLogger;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import static org.junit.jupiter.api.Assertions.*;

class PredictiveBrokerWarmupTest {
    @TempDir Path directory;

    @Test void missedArrivalExpiresWithoutCreatingAFakeConnectedDevice() throws Exception {
        verifyMissedArrival(false);
    }

    @Test void cancellationAtExpiryDoesNotMutateTheDispatchingBucket() throws Exception {
        verifyMissedArrival(true);
    }

    private void verifyMissedArrival(boolean retractAtDeadline) throws Exception {
        Timed.resetTimed(); Application.allApplications.clear(); Device.allDevices.clear();
        ComputingAppliance.allComputingAppliances.clear(); SimLogger.setLogging(0, false);
        Path xml = Path.of(System.getProperty("warmup.test.node.xml", "src/main/resources/demo/LPDS_original.xml"));
        ComputingAppliance node = new ComputingAppliance(xml.toString(), "test-fog", new GeoLocation(47.7,16.6),1);
        Instance instance = new Instance("test-instance", new VirtualAppliance("test-va",100,0,false,1073741824L),
                new AlterableResourceConstraints(2,.001,4294967296L),0);
        Application app = new Application("test-app",60000,250,2500,true,new RuntimeAwareApplicationStrategy(0.9,2.0),instance);
        node.addApplication(app);
        try (PredictiveBrokerWarmup control = new PredictiveBrokerWarmup(directory,"cv-prewarm",List.of(node),600000)) {
            // The unmodified LPDS fixture has a long physical-machine cold start.
            Timed.simulateUntil(300000);
            assertEquals(VirtualMachine.State.RUNNING,node.broker.vm.getState());
            app.subscribeApplication(); Timed.simulateUntil(361000);
            assertEquals(VirtualMachine.State.SHUTDOWN,node.broker.vm.getState());
            long now = Timed.getFireCount();
            JSONObject p = new JSONObject().put("model","ConstantVelocity").put("model_version","baseline-v1")
                    .put("device_id",0).put("origin_ms",now).put("target_ms",now+60000)
                    .put("predicted_latitude_deg",47.7).put("predicted_longitude_deg",16.6);
            JSONObject frame = new JSONObject().put("predictions",new JSONArray().put(p));
            p.put("target_ms",now+120000);
            assertThrows(IllegalArgumentException.class,()->control.observe("0",now,null,frame,true));
            p.put("target_ms",now+60000);
            if (retractAtDeadline) {
                // Queue a sibling callback first to exercise release while the deadline bucket is dispatched.
                new DeferredEvent(90000) {
                    @Override protected void eventAction() {
                        try { control.observe("0",Timed.getFireCount(),null,frame,false); }
                        catch (org.json.JSONException error) { throw new IllegalStateException(error); }
                    }
                };
            }
            control.observe("0",now,null,frame,true);
            Timed.simulateUntil(now+61000);
            assertEquals(VirtualMachine.State.RUNNING,node.broker.vm.getState(),"Reservation must survive an idle application tick");
            assertTrue(app.deviceList.isEmpty(),"Reservations must not masquerade as connected devices");
            Timed.simulateUntil(now+125000);
            assertEquals(VirtualMachine.State.SHUTDOWN,node.broker.vm.getState(),"A missed arrival must release readiness");
            Timed.simulateUntil(600001); control.finish();
            JSONObject result = new JSONObject(Files.readString(directory.resolve("broker_orchestration_summary.json")));
            assertEquals(retractAtDeadline ? 0 : 1,result.getInt("leases_expired"));
            assertEquals(retractAtDeadline ? 1 : 0,result.getInt("leases_cancelled"));
            assertEquals(0,result.getInt("leases_consumed"));
            assertEquals(0,result.getInt("pending_leases"));
            assertEquals(0,result.getInt("uploaded_bytes"));
        } finally { Timed.resetTimed(); }
    }
}
