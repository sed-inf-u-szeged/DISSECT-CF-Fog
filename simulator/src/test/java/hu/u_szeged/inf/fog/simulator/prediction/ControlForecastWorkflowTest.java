package hu.u_szeged.inf.fog.simulator.prediction;

import static org.junit.jupiter.api.Assertions.*;
import java.nio.file.*;
import java.util.*;
import org.json.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Kind;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Point;

class ControlForecastWorkflowTest {
    @TempDir Path temp;
    static final long STEP=60000;
    ForecastSnapshot position(String model,int minute,double north) {
        return ForecastSnapshot.position("run","0",model,"v1",model,minute*STEP,(minute+1)*STEP,
                new Point(47+minute*.001,16),new Point(north,16));
    }
    ForecastSnapshot queue(String model,int minute,double bytes) {
        return ForecastSnapshot.queue("run","node",model,"v1",model,minute*STEP,minute*STEP,(minute+3)*STEP,bytes);
    }
    Path output(String name) throws Exception {
        Path dir=System.getProperty("s14.contract.dir")==null?temp:Path.of(System.getProperty("s14.contract.dir"));
        Files.createDirectories(dir); Path path=dir.resolve(name);Files.deleteIfExists(path);return path;
    }
    @Test void extensionKeepsNativePredictionAndItsProvenance() {
        var source=position("ConstantVelocity",0,47.001);
        var derived=source.extendPosition(180000).prediction.orElseThrow();
        assertEquals(60000,source.prediction.orElseThrow().targetMs);
        assertEquals(180000,derived.targetMs); assertEquals(47.003,derived.predictedPosition.orElseThrow().latitudeDegrees,1e-10);
        assertEquals("LINEAR_DISPLACEMENT_EXTENSION",derived.derivation);
        assertEquals(60000,derived.sourceTargetMs.orElseThrow());
    }
    @Test void worstRecordedTcnForecastCannotEnterControlEvenWhenPreferred() throws Exception {
        Path log=temp.resolve("guard.jsonl");
        try(var s=new ControlModelSelector(Kind.POSITION,"run","0","TCN","candidate",log,180000,15)) {
            var bad=ForecastSnapshot.position("run","0","TCN","v0001","TCN",0,STEP,
                    new Point(47.26065943997383,16.727456133265918),new Point(-31.17927433688164,117.3429722899946));
            var hold=ForecastSnapshot.position("run","0","HoldPosition","","HoldPosition",0,STEP,
                    new Point(47.26065943997383,16.727456133265918),new Point(47.26065943997383,16.727456133265918));
            s.observe(0,new double[]{47.26065943997383,16.727456133265918},List.of(bad,hold),true);
            assertEquals("HoldPosition",s.snapshot().prediction.orElseThrow().model);
        }
        var row=new JSONObject(Files.readString(log));
        assertEquals("EXCEEDS_SCENARIO_TRAVEL_BOUND",row.getJSONArray("rejected").getJSONObject(0).getString("reason"));
        assertEquals(2,row.getJSONArray("source_candidates").length());
    }
    @Test void sharedMaturedTargetsAndGuardAreIndependentlyReplayable() throws Exception {
        Path log=output("position.jsonl");
        try(var s=new ControlModelSelector(Kind.POSITION,"run","0","TCN","candidate",log,180000,15)) {
            for(int i=0;i<100;i++) {
                var candidates=new ArrayList<>(List.of(position("HoldPosition",i,47+i*.001),
                        position("TCN",i,47+(i+1)*.001)));
                if(i==80)candidates.set(1,position("TCN",i,-31));
                s.observe(i*STEP,new double[]{47+i*.001,16},i==99?List.of():candidates,i!=99);
                if(i==65)assertEquals("HoldPosition",s.snapshot().prediction.orElseThrow().model);
                if(i==66)assertEquals("TCN",s.snapshot().prediction.orElseThrow().model);
                if(i==80)assertEquals("HoldPosition",s.snapshot().prediction.orElseThrow().model);
            }
            assertEquals(ForecastSnapshot.Status.SAMPLING_ENDED,s.snapshot().status);
        }
    }
    @Test void workloadVectorGapsDoNotMakeQualificationImpossible() throws Exception {
        Path log=output("queue.jsonl");
        try(var s=new ControlModelSelector(Kind.QUEUED_BYTES,"run","node","TCN","candidate",log,180000,0)) {
            for(int i=0;i<140;i++) {
                // Native 64-step vectors leave two missing 3-step-ahead points per block.
                List<ForecastSnapshot> candidates=i%64>=62?List.of():List.of(queue("LR",i,80),queue("TCN",i,100));
                s.observe(i*STEP,new double[]{100},candidates,true);
                if(i==70||i==130)assertEquals("TCN",s.snapshot().prediction.orElseThrow().model);
            }
        }
        var row=new JSONObject(Files.readAllLines(log).get(70));
        var targets=row.getJSONArray("common_targets_ms"); assertEquals(64,targets.length());
        for(int i=0;i<targets.length();i++)assertTrue(targets.getLong(i)<=70*STEP);
    }
    @Test void scenarioSpeedBoundAppliesToBaselinesAsWell() throws Exception {
        try(var s=new ControlModelSelector(Kind.POSITION,"run","0","ConstantVelocity","candidate",temp.resolve("b.jsonl"),180000,2)) {
            s.observe(0,new double[]{47,16},List.of(position("HoldPosition",0,47),position("ConstantVelocity",0,47.01)),true);
            assertEquals("HoldPosition",s.snapshot().prediction.orElseThrow().model);
        }
    }
    @Test void nativeThreeMinuteQueueValueIsUsedWithoutMultiplication() throws Exception {
        try(var s=new ControlModelSelector(Kind.QUEUED_BYTES,"run","node","LR","candidate",temp.resolve("q.jsonl"),180000,0)) {
            s.observe(0,new double[]{0},List.of(queue("LR",0,14000)),true);
            assertEquals(14000,s.snapshot().prediction.orElseThrow().queuedBytes.orElseThrow());
            assertNull(s.snapshot().prediction.orElseThrow().derivation);
        }
    }
    @Test void nonIntegralHorizonIsRejected() {
        assertThrows(IllegalArgumentException.class,()->new ControlModelSelector(Kind.POSITION,"run","0","auto","candidate",temp.resolve("invalid.jsonl"),90000,15));
    }
    @Test void unsupportedGpsRemainsAFailClosedProtocolError() {
        assertThrows(IllegalArgumentException.class,()->new Point(Double.NaN,16));
        assertThrows(IllegalArgumentException.class,()->new Point(91,16));
    }
}
