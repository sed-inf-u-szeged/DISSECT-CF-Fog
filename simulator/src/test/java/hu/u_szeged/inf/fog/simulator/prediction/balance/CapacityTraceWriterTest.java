package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static org.junit.jupiter.api.Assertions.*;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.constraints.AlterableResourceConstraints;
import hu.mta.sztaki.lpds.cloud.simulator.io.VirtualAppliance;
import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.application.MobilityTaskMetrics;
import hu.u_szeged.inf.fog.simulator.application.strategy.ApplicationStrategy;
import hu.u_szeged.inf.fog.simulator.iot.Device;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.provider.Instance;
import hu.u_szeged.inf.fog.simulator.util.SimLogger;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.OptionalLong;
import java.util.Set;
import java.util.stream.Collectors;
import org.json.JSONObject;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Native tasks and causal recorded decisions, without Python models or a research benchmark. */
class CapacityTraceWriterTest {
    static final String RUN = "s08a-contract";
    static final long GIB = 1024L * 1024 * 1024;
    @TempDir Path temp;
    @BeforeEach void reset() {
        Timed.resetTimed(); Application.allApplications.clear(); ComputingAppliance.allComputingAppliances.clear();
        Device.allDevices.clear(); Instance.allInstances.clear(); Application.totalProcessedSize = 0;
        SimLogger.setLogging(0, false);
    }
    @AfterEach void cleanup() { reset(); }
    private Application node(String name) throws Exception {
        ComputingAppliance node = new ComputingAppliance("src/main/resources/demo/XML_examples/LPDS_16.xml",
                name, new GeoLocation(47.7, 16.6), 30);
        Instance spec = new Instance(name + "-spec", new VirtualAppliance(name + "-image", .01, 0, false, 1024),
                new AlterableResourceConstraints(2, .001, 4 * GIB), 0);
        Application app = new Application(name + "-app", 1000, 5120, 1, true, new ApplicationStrategy() {
            @Override public void findApplication(long bytes) { }
        }, spec);
        node.addApplication(app); return app;
    }
    private CapacityControlConfig config() {
        return new CapacityControlConfig(.002, 4 * GIB, new BalanceInput.Config(240000,60000,2000,2000,8,1000),1000,1000,1);
    }
    private PredictiveCapacityController controller(CapacityTraceWriter trace) {
        return new PredictiveCapacityController(RUN,config(),List.copyOf(ComputingAppliance.allComputingAppliances),trace);
    }
    private CapacityTraceWriter writer(Path dir) throws Exception {
        Files.createDirectories(dir);
        return new CapacityTraceWriter(dir,RUN,config(),ComputingAppliance.allComputingAppliances.stream().map(n->n.name).collect(Collectors.toList()));
    }
    private ForecastSnapshot queue(String id) {
        long now=Timed.getFireCount(); return ForecastSnapshot.queue(RUN,id,"ARIMA","online-v1","selected",now,now,now+60000,0);
    }
    private void step(PredictiveCapacityController c) { c.step(this::queue,List.of(),false,false); }
    private void advance(long ms) { Timed.simulateUntil(Timed.getFireCount()+ms); }
    private List<JSONObject> records(Path dir) throws Exception {
        List<JSONObject> values=new ArrayList<>();
        for(String line:Files.readAllLines(dir.resolve(CapacityTraceWriter.FILE_NAME))) values.add(new JSONObject(line));
        return values;
    }
    private JSONObject last(List<JSONObject> rows,String type) throws Exception {
        JSONObject found=null; for(JSONObject row:rows) if(row.getString("type").equals(type))found=row;
        assertNotNull(found); return found;
    }
    private void export(Path from,String name) throws Exception {
        Path out=Path.of("target/capacity-trace-contract",name); Files.createDirectories(out);
        Files.copy(from.resolve(CapacityTraceWriter.FILE_NAME),out.resolve(CapacityTraceWriter.FILE_NAME),java.nio.file.StandardCopyOption.REPLACE_EXISTING);
    }

    @Test void nativeCompletionProducesPairedRecordsAndVerifiedDigest() throws Exception {
        Application app=node("one"); app.receivedData=3*5120;
        try(CapacityTraceWriter trace=writer(temp)) {
            PredictiveCapacityController c=controller(trace);
            CapacitySimulationLoop.simulate(1000,100000,500000,(i,t)->{},ended->c.step(this::queue,List.of(),ended,ended));
            assertTrue(c.execution.isFinished()); assertEquals(3*5120,MobilityTaskMetrics.completedBytes(app));
            trace.complete(c);
            assertThrows(IllegalStateException.class,()->trace.complete(c));
        }
        List<JSONObject> rows=records(temp); JSONObject end=rows.get(rows.size()-1);
        assertEquals("END",end.getString("type")); assertEquals((rows.size()-2)/2,end.getInt("applied_count"));
        List<String> lines=Files.readAllLines(temp.resolve(CapacityTraceWriter.FILE_NAME));
        byte[] bytes=(String.join("\n",lines.subList(0,lines.size()-1))+"\n").getBytes(StandardCharsets.UTF_8);
        StringBuilder hash=new StringBuilder(); for(byte b:MessageDigest.getInstance("SHA-256").digest(bytes))hash.append(String.format("%02x",b&255));
        assertEquals(hash.toString(),end.getString("content_sha256"));
        for(int i=1;i<rows.size()-1;i+=2) {
            assertEquals("PLAN",rows.get(i).getString("type")); assertEquals("APPLIED",rows.get(i+1).getString("type"));
            assertEquals(rows.get(i).getString("decision_id"),rows.get(i+1).getString("decision_id"));
            assertEquals(rows.get(i).getLong("at_ms"),rows.get(i+1).getLong("at_ms"));
        }
        export(temp,"complete");
    }
    @Test void recordingDoesNotChangeNativeCompletionOrEventClock() throws Exception {
        Application app=node("one"); app.receivedData=5120; PredictiveCapacityController a=controller(null);
        CapacitySimulationLoop.simulate(1000,100000,500000,(i,t)->{},e->a.step(this::queue,List.of(),e,e));
        long end=Timed.getFireCount(),completed=MobilityTaskMetrics.completedBytes(app),rounds=a.decisionCount();
        reset(); app=node("one"); app.receivedData=5120;
        try(CapacityTraceWriter trace=writer(temp)) {
            PredictiveCapacityController b=controller(trace);
            CapacitySimulationLoop.simulate(1000,100000,500000,(i,t)->{},e->b.step(this::queue,List.of(),e,e)); trace.complete(b);
            assertEquals(rounds,b.decisionCount()); assertEquals(end,Timed.getFireCount()); assertEquals(-1,Timed.getNextFire());
            assertEquals(completed,MobilityTaskMetrics.completedBytes(app));
        }
    }
    @Test void noRecorderCreatesNoRecording() throws Exception {
        node("one"); PredictiveCapacityController c=controller(null); advance(100000); step(c);
        assertFalse(Files.exists(temp.resolve(CapacityTraceWriter.FILE_NAME)));
    }
    @Test void neverOverwritesExistingRecording() throws Exception {
        node("one"); Path file=temp.resolve(CapacityTraceWriter.FILE_NAME); Files.writeString(file,"existing result");
        assertThrows(java.nio.file.FileAlreadyExistsException.class,()->writer(temp)); assertEquals("existing result",Files.readString(file));
    }
    @Test void failedRecorderStopsBeforeNativeAllocation() throws Exception {
        Application app=node("one"); app.receivedData=5120;
        CapacityTraceWriter trace=writer(temp); PredictiveCapacityController c=controller(trace); advance(100000); trace.close();
        assertThrows(IllegalStateException.class,()->step(c)); assertTrue(app.utilisedVms.isEmpty());
        assertEquals(0,c.execution.commitments().memoryBytes);
    }
    @Test void incompleteExecutionCannotAcquireCompletionMarker() throws Exception {
        Application app=node("one"); app.receivedData=5120;
        try(CapacityTraceWriter trace=writer(temp)) {
            PredictiveCapacityController c=controller(trace); advance(100000); step(c);
            assertThrows(IllegalStateException.class,()->trace.complete(c));
        }
        assertFalse(Files.readString(temp.resolve(CapacityTraceWriter.FILE_NAME)).contains("\"END\"")); export(temp,"incomplete");
    }
    @Test void failedAfterPlanRetainsUnconfirmedPlanAndError() throws Exception {
        Application app=node("one"); app.receivedData=5120;
        try(CapacityTraceWriter trace=writer(temp)) {
            PredictiveCapacityController.Recorder stop=new PredictiveCapacityController.Recorder() {
                public void planned(String id,CapacityBalancePolicy.Plan p,List<PredictiveCapacityController.DeviceInput> d,
                        boolean ended,boolean settled,Set<String> terminal,hu.u_szeged.inf.fog.simulator.application.CapacityLifecycleExecutor e) {
                    trace.planned(id,p,d,ended,settled,terminal,e); throw new IllegalStateException("injected interruption");
                }
                public void applied(String id,CapacityBalancePolicy.Plan p,List<NodeStateSnapshot> n,
                        hu.u_szeged.inf.fog.simulator.application.CapacityLifecycleExecutor e) { fail("Must not execute"); }
            };
            PredictiveCapacityController c=new PredictiveCapacityController(RUN,config(),List.copyOf(ComputingAppliance.allComputingAppliances),stop);
            advance(100000); Exception error=assertThrows(IllegalStateException.class,()->step(c)); trace.failure(error);
            assertTrue(app.utilisedVms.isEmpty());
        }
        assertEquals(List.of("HEADER","PLAN","ERROR"),records(temp).stream().map(r->r.optString("type")).collect(Collectors.toList()));
        export(temp,"failed");
    }
    @Test void unavailableForecastsRemainUnknownNotZero() throws Exception {
        node("one");
        try(CapacityTraceWriter trace=writer(temp)) {
            PredictiveCapacityController c=controller(trace); advance(100000);
            ForecastSnapshot f=ForecastSnapshot.unavailable(ForecastSnapshot.Kind.POSITION,RUN,"0",ForecastSnapshot.Status.WARMING_UP,OptionalLong.empty());
            c.step(id->ForecastSnapshot.unavailable(ForecastSnapshot.Kind.QUEUED_BYTES,RUN,id,ForecastSnapshot.Status.WARMING_UP,OptionalLong.empty()),
                    List.of(new PredictiveCapacityController.DeviceInput("0",f,null)),false,false);
        }
        JSONObject p=last(records(temp),"PLAN"), w=p.getJSONArray("nodes").getJSONObject(0).getJSONObject("workload_forecast");
        assertEquals("WARMING_UP",w.getString("status")); assertTrue(w.isNull("prediction"));
        assertEquals("FORECAST_UNAVAILABLE",p.getJSONArray("mobility").getJSONObject(0).getString("connection_status")); export(temp,"unknown");
    }
    @Test void futureSelectedForecastCannotLeakValuesIntoDecision() throws Exception {
        node("one");
        try(CapacityTraceWriter trace=writer(temp)) {
            PredictiveCapacityController c=controller(trace); advance(100000); long now=Timed.getFireCount();
            c.step(id->ForecastSnapshot.queue(RUN,id,"future","v1","future",now+1,now+1,now+60000,777),List.of(),false,false);
        }
        JSONObject w=last(records(temp),"PLAN").getJSONArray("nodes").getJSONObject(0).getJSONObject("workload_forecast");
        assertEquals("AFTER_CUTOFF",w.getString("status")); assertTrue(w.isNull("prediction")); export(temp,"future-rejected");
    }
    @Test void positionSignalsKeepEnterAndLeaveSeparateFromQueueBytes() throws Exception {
        node("Dű节点");
        try(CapacityTraceWriter trace=writer(temp)) {
            PredictiveCapacityController c=controller(trace); advance(100000); long now=Timed.getFireCount();
            ForecastSnapshot.Point inside=new ForecastSnapshot.Point(47.7,16.6),outside=new ForecastSnapshot.Point(46.7,16.6);
            List<PredictiveCapacityController.DeviceInput> d=new ArrayList<>();
            d.add(new PredictiveCapacityController.DeviceInput("0",ForecastSnapshot.position(RUN,"0","CV","v1","selected",now,now+60000,outside,inside),
                    new MobilityForecastAdapter.ConnectionObservation(RUN,"0",now,Optional.empty())));
            d.add(new PredictiveCapacityController.DeviceInput("1",ForecastSnapshot.position(RUN,"1","CV","v1","selected",now,now+30000,inside,outside),
                    new MobilityForecastAdapter.ConnectionObservation(RUN,"1",now,Optional.empty())));
            c.step(this::queue,d,false,false);
        }
        JSONObject p=last(records(temp),"PLAN");
        assertEquals("ENTER",p.getJSONArray("mobility").getJSONObject(0).getJSONArray("coverage").getJSONObject(0).getString("geometry"));
        assertEquals("LEAVE",p.getJSONArray("mobility").getJSONObject(1).getJSONArray("coverage").getJSONObject(0).getString("geometry"));
        assertEquals("NOT_ESTIMATED",records(temp).get(0).getJSONObject("semantics").getString("arriving_bytes")); export(temp,"mobility");
    }
    @Test void recommendationDoesNotMasqueradeAsReadyCapacity() throws Exception {
        Application app=node("one"); app.receivedData=5120;
        try(CapacityTraceWriter trace=writer(temp)) {
            PredictiveCapacityController c=controller(trace); advance(100000); step(c);
        }
        List<JSONObject> rows=records(temp); JSONObject planned=last(rows,"PLAN").getJSONArray("nodes").getJSONObject(0);
        JSONObject after=last(rows,"APPLIED").getJSONArray("nodes").getJSONObject(0);
        assertEquals(0,planned.getInt("reserved_capacity")); assertEquals(1,planned.getInt("approved_target"));
        JSONObject vm=after.getJSONArray("applications").getJSONObject(0).getJSONArray("instances").getJSONObject(0);
        assertFalse(vm.getBoolean("native_ready")); assertFalse(vm.isNull("allocated"));
    }
    @Test void actualDrainFlagsRemainDistinctFromPlanReassessmentAssumptions() throws Exception {
        Application app=node("one"); app.receivedData=5120;
        try(CapacityTraceWriter trace=writer(temp)) {
            PredictiveCapacityController c=controller(trace); advance(100000); step(c); advance(3000); step(c); advance(2000); step(c);
            assertEquals(1,c.execution.drainingInstanceIds("one").size());
            app.receivedData+=5120; advance(1); step(c); assertTrue(c.execution.drainingInstanceIds("one").isEmpty());
        }
        List<JSONObject> rows=records(temp); JSONObject plan=last(rows,"PLAN").getJSONArray("nodes").getJSONObject(0);
        assertEquals(0,plan.getJSONObject("timing").getJSONArray("assumed_draining_instance_ids").length());
        assertTrue(plan.getJSONObject("before").getJSONArray("applications").getJSONObject(0).getJSONArray("instances").getJSONObject(0).getBoolean("draining"));
        assertFalse(last(rows,"APPLIED").getJSONArray("nodes").getJSONObject(0).getJSONArray("applications").getJSONObject(0).getJSONArray("instances").getJSONObject(0).getBoolean("draining"));
        export(temp,"drain-cancel");
    }
    @Test void infiniteClearanceHasExplicitStatusAndValidJson() throws Exception {
        assertEquals("UNBOUNDED",CapacityTraceJson.estimate(Double.POSITIVE_INFINITY).getString("status"));
        assertTrue(CapacityTraceJson.estimate(Double.POSITIVE_INFINITY).isNull("value"));
        assertEquals("UNAVAILABLE",CapacityTraceJson.estimate(java.util.OptionalDouble.empty()).getString("status"));
        assertThrows(IllegalArgumentException.class,()->CapacityTraceJson.estimate(Double.NaN));
    }
}
