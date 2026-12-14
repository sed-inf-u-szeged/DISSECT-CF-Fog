package hu.u_szeged.inf.fog.simulator.prediction;

import static org.junit.jupiter.api.Assertions.*;
import java.nio.file.*;
import java.util.*;
import org.json.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Kind;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Point;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Status;

class ControlModelSelectorTest {
    @TempDir Path temp;
    static final long STEP=60000;
    ControlModelSelector selector(Kind kind,String preferred) throws Exception {
        return new ControlModelSelector(kind,"run","node",preferred,"candidate",temp.resolve(UUID.randomUUID()+".jsonl"));
    }
    ForecastSnapshot queue(String model,String version,int minute,double value) {
        long now=minute*STEP;
        return ForecastSnapshot.queue("run","node",model,version,model,now,now,now+STEP,value);
    }
    ForecastSnapshot position(String model,String version,int minute,double target) {
        long now=minute*STEP;
        return ForecastSnapshot.position("run","node",model,version,model,now,now+STEP,
                new Point(47+minute*.001,16),new Point(target,16));
    }
    String model(ControlModelSelector s) {return s.snapshot().prediction.orElseThrow().model;}

    @Test void noForecastRemainsMissingAndFinalSampleCannotCreateAPrediction() throws Exception {
        try(var s=selector(Kind.QUEUED_BYTES,"auto")) {
            s.observe(0,new double[]{0},List.of(),true);
            assertEquals(Status.WARMING_UP,s.snapshot().status);
            assertTrue(s.snapshot().prediction.isEmpty());
            s.observe(STEP,new double[]{0},List.of(),false);
            assertEquals(Status.SAMPLING_ENDED,s.snapshot().status);
            assertEquals("SAMPLING_ENDED",s.snapshot().selectionReason);
            assertThrows(IllegalArgumentException.class,()->s.observe(2*STEP,new double[]{0},List.of(),true));
        }
    }
    @Test void manualBaselineIsUsedImmediatelyAndChoiceMetadataSurvivesExpiry() throws Exception {
        try(var s=selector(Kind.QUEUED_BYTES,"ARIMA")) {
            s.observe(0,new double[]{10},List.of(queue("LR","online-v1",0,10),queue("ARIMA","online-v1",0,20)),true);
            assertEquals("ARIMA",model(s));assertEquals("PREFERRED_BASELINE",s.snapshot().selectionReason);
            var expired=s.snapshot().at("run","node",STEP,STEP);
            assertEquals(Status.EXPIRED,expired.status);assertEquals("ARIMA",expired.controlPreference);
        }
    }
    @Test void manualNeuralNeeds64MaturedTargetsNotJust64IssuedPredictions() throws Exception {
        try(var s=selector(Kind.QUEUED_BYTES,"GRU")) {
            for(int i=0;i<=64;i++) {
                s.observe(i*STEP,new double[]{100},List.of(queue("LR","online-v1",i,80),queue("GRU","v0001",i,100)),true);
                assertEquals(i<64?"LR":"GRU",model(s));
            }
            assertEquals("PREFERRED_QUALIFIED",s.snapshot().selectionReason);
        }
    }
    @Test void manualNeuralFallsBackWhenQualityIsLow() throws Exception {
        try(var s=selector(Kind.QUEUED_BYTES,"PatchTST")) {
            for(int i=0;i<=65;i++) s.observe(i*STEP,new double[]{100},List.of(queue("LR","online-v1",i,100),queue("PatchTST","v0001",i,1000)),true);
            assertEquals("LR",model(s));assertEquals("PREFERRED_NOT_QUALIFIED_OR_UNAVAILABLE",s.snapshot().selectionReason);
        }
    }
    @Test void zeroActualUsesAbsoluteToleranceAndNeverDividesByZero() throws Exception {
        try(var s=selector(Kind.QUEUED_BYTES,"GRU")) {
            for(int i=0;i<=64;i++) s.observe(i*STEP,new double[]{0},List.of(queue("LR","online-v1",i,0),queue("GRU","v0001",i,.09)),true);
            assertEquals("GRU",model(s));
        }
    }
    @Test void autoPrefersTheMeasuredBetterBaselineOnConstantSpeedMotion() throws Exception {
        try(var s=selector(Kind.POSITION,"auto")) {
            for(int i=0;i<=64;i++) s.observe(i*STEP,new double[]{47+i*.001,16},List.of(
                position("HoldPosition","",i,47+i*.001),position("ConstantVelocity","",i,47+(i+1)*.001)),true);
            assertEquals("ConstantVelocity",model(s));
        }
    }
    @Test void mobilityNeuralMustBeatTheBestBaselineNotJustHoldPosition() throws Exception {
        try(var s=selector(Kind.POSITION,"GRU")) {
            for(int i=0;i<=64;i++) s.observe(i*STEP,new double[]{47+i*.001,16},List.of(
                position("HoldPosition","",i,47+i*.001),position("ConstantVelocity","",i,47+(i+1)*.001),
                position("GRU","v0001",i,47+(i+.5)*.001)),true);
            assertEquals("ConstantVelocity",model(s));
        }
    }
    @Test void previousQualifiedVersionRemainsUsableWhileNewVersionWarms() throws Exception {
        try(var s=selector(Kind.QUEUED_BYTES,"TCN")) {
            for(int i=0;i<=65;i++) {
                var candidates=new ArrayList<>(List.of(queue("LR","online-v1",i,80),queue("TCN","v0001",i,100)));
                if(i>=63)candidates.add(queue("TCN","v0002",i,100));
                s.observe(i*STEP,new double[]{100},candidates,true);
            }
            assertEquals("TCN",model(s));assertEquals("v0001",s.snapshot().prediction.orElseThrow().modelVersion);
            s.observe(66*STEP,new double[]{100},List.of(queue("LR","online-v1",66,80),queue("TCN","v0002",66,100)),true);
            assertEquals("LR",model(s));
        }
    }
    @Test void aReappearingVersionDoesNotReuseBrokenEvaluationWindows() throws Exception {
        try(var s=selector(Kind.QUEUED_BYTES,"GRU")) {
            for(int i=0;i<=64;i++)s.observe(i*STEP,new double[]{100},List.of(queue("LR","v",i,80),queue("GRU","v1",i,100)),true);
            s.observe(65*STEP,new double[]{100},List.of(queue("LR","v",65,80)),true);
            s.observe(66*STEP,new double[]{100},List.of(queue("LR","v",66,80),queue("GRU","v1",66,100)),true);
            assertEquals("LR",model(s));
        }
    }
    @Test void unrelatedIdentityFutureOriginsAndDuplicateVersionsCannotEnterControl() throws Exception {
        try(var s=selector(Kind.QUEUED_BYTES,"auto")) {
            var wrong=ForecastSnapshot.queue("other","node","LR","v","lr",0,0,STEP,1);
            assertThrows(IllegalArgumentException.class,()->s.observe(0,new double[]{0},List.of(wrong),true));
        }
        try(var s=selector(Kind.QUEUED_BYTES,"auto")) {
            assertThrows(IllegalArgumentException.class,()->s.observe(0,new double[]{0},List.of(queue("LR","v",1,1)),true));
        }
        try(var s=selector(Kind.QUEUED_BYTES,"auto")) {
            var p=queue("LR","v",0,1);
            assertThrows(IllegalArgumentException.class,()->s.observe(0,new double[]{0},List.of(p,p),true));
        }
    }
    @Test void mismatchedPositionAnchorAndNoncontiguousObservationsAreRejected() throws Exception {
        try(var s=selector(Kind.POSITION,"auto")) {
            assertThrows(IllegalArgumentException.class,()->s.observe(0,new double[]{48,16},List.of(position("HoldPosition","",0,47)),true));
        }
        try(var s=selector(Kind.QUEUED_BYTES,"auto")) {
            s.observe(0,new double[]{0},List.of(),true);
            assertThrows(IllegalArgumentException.class,()->s.observe(2*STEP,new double[]{0},List.of(),true));
        }
    }
    @Test void decisionsCanBeReproducedFromLoggedCandidatesAndObservedSamples() throws Exception {
        Path log=temp.resolve("audit.jsonl");
        try(var s=new ControlModelSelector(Kind.QUEUED_BYTES,"run","node","auto","candidate",log)) {
            s.observe(0,new double[]{100},List.of(queue("LR","online-v1",0,80)),true);
        }
        var row=new JSONObject(Files.readString(log));
        assertEquals(100,row.getJSONArray("actual").getDouble(0));
        assertEquals(80,row.getJSONObject("selected").getJSONArray("value").getDouble(0));
        assertEquals("BASELINE_WARMUP",row.getString("reason"));
        assertEquals(0,row.getJSONArray("scores").length());
    }
}
