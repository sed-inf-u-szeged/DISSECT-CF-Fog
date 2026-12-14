package hu.u_szeged.inf.fog.simulator.prediction;

import static org.junit.jupiter.api.Assertions.*;
import hu.u_szeged.inf.fog.simulator.prediction.lifecycle.LifecycleCoordinator;
import hu.u_szeged.inf.fog.simulator.prediction.balance.WorkloadForecastAdapter;
import hu.u_szeged.inf.fog.simulator.prediction.lifecycle.LifecycleManager;
import hu.u_szeged.inf.fog.simulator.prediction.lifecycle.LifecyclePolicy;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class NodeLoadLearningTest {
    @TempDir Path output;
    @BeforeEach void setup() { LifecycleManager.getInstance().reset(); }
    @AfterEach void cleanup() { LifecycleManager.getInstance().reset(); }

    static final class Fake implements NodeLoadLearning.Backend {
        final List<JSONObject> requests = new ArrayList<>();
        double prediction = 100;
        @Override public JSONObject request(JSONObject request) throws org.json.JSONException {
            requests.add(request);
            if (request.getString("op").equals("TRAIN")) {
                return new JSONObject().put("training_seconds", .1).put("training_windows", request.getInt("window_points") - 255);
            }
            JSONArray result = new JSONArray();
            for (int i = 0; i < 64; i++) { result.put(prediction); }
            return new JSONObject().put("values", result).put("inference_ms", 1)
                    .put("usable", true).put("raw_values", result).put("clipped_count", 0)
                    .put("status", new JSONObject().put("status", "test-double"));
        }
        @Override public void close() { }
    }

    @Test void longerControlHorizonUsesIssuedVectorAndCanQualifyAcrossItsGaps() throws Exception {
        int neuralSelections=0;
        try (NodeLoadLearning model=new NodeLoadLearning(output,List.of("TCN"),"candidate",1,new Fake())) {
            model.setControlModel("TCN"); model.setControlHorizon(180000);
            for(int i=0;i<480;i++) {
                model.observe("west",i,i*60000L,100);
                var f=model.controlForecast("west");
                if(f.prediction.isPresent()) {
                    assertEquals((i+3)*60000L,f.prediction.orElseThrow().targetMs);
                    assertEquals(100,f.prediction.orElseThrow().queuedBytes.orElseThrow());
                    if(f.prediction.orElseThrow().model.equals("TCN"))neuralSelections++;
                }
                if(i==191)assertEquals(192*60000L,model.selectedForecast("west").prediction.orElseThrow().targetMs);
            }
        }
        assertTrue(neuralSelections>0,"Training candidates must remain eligible with a three-minute horizon");
    }

    @Test void publishesTrainingBeforeTheWorkerAndOnlyCompleteCausalVectors() throws Exception {
        List<String> kinds = new ArrayList<>();
        List<JSONObject> live = new ArrayList<>();
        Fake delegate = new Fake();
        NodeLoadLearning.Backend backend = new NodeLoadLearning.Backend() {
            @Override public JSONObject request(JSONObject request) throws org.json.JSONException {
                if (request.getString("op").equals("TRAIN")) {
                    assertEquals("EVENT", kinds.get(kinds.size() - 1));
                    assertEquals("TRAINING", live.get(live.size() - 1).getString("event"));
                }
                return delegate.request(request);
            }
            @Override public void close() { }
        };
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("LSTM"), "candidate", 1, backend)) {
            model.setListener((kind, row) -> { kinds.add(kind); live.add(row); });
            for (int i = 0; i <= 286; i++) { model.observe("west", i, i * 60000L, 100); }
            assertFalse(live.stream().anyMatch(r -> "LSTM".equals(r.optString("model")) && r.has("actual_bytes")));
            int vector = -1;
            for (int i = 0; i < live.size(); i++) { if (kinds.get(i).equals("VECTOR") && live.get(i).optString("model").equals("LSTM")) { vector = i; break; } }
            assertEquals(64, live.get(vector).getJSONArray("values").length());
            assertEquals(286, live.get(vector).getInt("origin_index"));
            model.observe("west", 287, 287 * 60000L, 200);
            JSONObject evaluated = live.stream().filter(r -> r.optString("model").equals("LSTM") && r.has("actual_bytes")).findFirst().orElseThrow();
            assertEquals(287 * 60000L, evaluated.getLong("time_ms"));
            assertEquals(200, evaluated.getDouble("actual_bytes"));
            model.finish();
        }
    }

    @Test void anInvalidVectorNeverPublishesOrPartiallyWritesTargets() throws Exception {
        Fake delegate = new Fake();
        NodeLoadLearning.Backend backend = new NodeLoadLearning.Backend() {
            @Override public JSONObject request(JSONObject request) throws org.json.JSONException {
                JSONObject result = delegate.request(request);
                if (request.getString("op").equals("PREDICT")) { result.getJSONArray("values").put(63, -1); }
                return result;
            }
            @Override public void close() { }
        };
        List<String> kinds = new ArrayList<>();
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("TCN"), "candidate", 1, backend)) {
            model.setListener((kind, row) -> { if (row.optString("model").equals("TCN")) { kinds.add(kind); } });
            for (int i = 0; i < 286; i++) { model.observe("west", i, i * 60000L, 100); }
            assertThrows(java.io.IOException.class, () -> model.observe("west", 286, 286 * 60000L, 100));
            assertFalse(kinds.contains("VECTOR"));
        }
        assertEquals(1, Files.readAllLines(output.resolve("node_load_model_predictions.csv")).size());
    }

    private List<JSONObject> events() throws Exception {
        List<JSONObject> result = new ArrayList<>();
        for (String line : Files.readAllLines(output.resolve("node_load_model_events.jsonl"))) { result.add(new JSONObject(line)); }
        return result;
    }
    private boolean hasEvent(String name, int index) throws Exception {
        for (JSONObject event : events()) {
            if (event.getString("event").equals(name) && event.getInt("sample_index") == index) { return true; }
        }
        return false;
    }

    @Test void usesPastOnlyAndWaitsFor64ActualTargets() throws Exception {
        Fake backend = new Fake();
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("LSTM", "TCN", "GRU", "PatchTST"), "candidate", 40, backend)) {
            for (int i = 0; i < 286; i++) { model.observe("west", i, i * 60000L, 100); }
            assertTrue(backend.requests.stream().noneMatch(r -> r.optString("op").equals("TRAIN")));
            model.observe("west", 286, 286 * 60000L, 100);
            JSONObject train = backend.requests.stream().filter(r -> r.optString("op").equals("TRAIN")).findFirst().orElseThrow();
            assertEquals(287, train.getJSONArray("values").length());
            assertEquals(286, train.getInt("origin_index"));
            for (int i = 287; i < 350; i++) { model.observe("west", i, i * 60000L, 100); }
            assertFalse(hasEvent("QUALIFIED", 349));
            model.observe("west", 350, 350 * 60000L, 100);
            assertTrue(hasEvent("QUALIFIED", 350)); assertTrue(hasEvent("PROMOTED", 350));
            model.finish();
        }
        JSONObject summary = new JSONObject(Files.readString(output.resolve("node_load_model_summary.json")));
        assertEquals(64, summary.getJSONArray("versions").getJSONObject(0).getInt("matched"));
        assertEquals(64, summary.getJSONArray("versions").getJSONObject(0).getInt("unmatched"));
        assertFalse(summary.getBoolean("resource_control"));
        List<String> selected = Files.readAllLines(output.resolve("node_load_model_selection.csv"));
        assertTrue(selected.get(selected.size()-2).contains(",LR,online-v1,"));
        // The shared lifecycle breaks identical scores by predictor name: GRU wins this tie.
        assertTrue(selected.get(selected.size()-1).contains(",GRU,v0001,350,1,100.0"));
        assertEquals(4, events().stream().filter(e -> e.optString("event").equals("QUALIFIED")).count());
    }

    @Test void baselinesRunWithoutNeuralModelsAfter192PastSamples() throws Exception {
        Fake backend = new Fake();
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of(), "candidate", 40, backend)) {
            for (int i = 0; i < 191; i++) { model.observe("west", i, i * 60000L, i); }
            assertTrue(backend.requests.isEmpty());
            for (int i = 191; i <= 256; i++) { model.observe("west", i, i * 60000L, i); }
            model.finish();
        }
        assertEquals(6, backend.requests.size());
        for (JSONObject request : backend.requests) {
            assertEquals("BASELINE", request.getString("op"));
            int origin = request.getInt("origin_index");
            assertTrue(origin == 191 || origin == 255);
            JSONArray input = request.getJSONArray("values");
            assertEquals(192, input.length());
            assertEquals(origin - 191, input.getDouble(0));
            assertEquals(origin, input.getDouble(191));
        }
        List<String> selected = Files.readAllLines(output.resolve("node_load_model_selection.csv"));
        assertEquals(67, selected.size());
        assertTrue(selected.get(1).contains(",191,11460000,192,11520000,LR,online-v1,191,1,"));
        assertFalse(Files.exists(output.resolve("node_load_predictions.csv")));
        assertEquals(385, Files.readAllLines(output.resolve("node_load_baseline_predictions.csv")).size());
    }

    @Test void unavailableLrUsesArimaAndNeverRenamesAFailedForecast() throws Exception {
        Fake delegate = new Fake();
        NodeLoadLearning.Backend backend = new NodeLoadLearning.Backend() {
            @Override public JSONObject request(JSONObject request) throws org.json.JSONException {
                JSONObject reply = delegate.request(request);
                if (request.getString("model").equals("LR")) {
                    return reply.put("usable", false).put("values", new JSONArray())
                            .put("raw_values", new JSONArray()).put("status", new JSONObject().put("status", "failed"));
                }
                return reply;
            }
            @Override public void close() { }
        };
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of(), "candidate", 40, backend)) {
            for (int i = 0; i <= 191; i++) { model.observe("west", i, i * 60000L, 100); }
            model.finish();
        }
        assertTrue(Files.readAllLines(output.resolve("node_load_model_selection.csv")).get(1).contains(",ARIMA,online-v1,191,1,"));
        assertEquals(129, Files.readAllLines(output.resolve("node_load_baseline_predictions.csv")).size());
    }

    @Test void debugWaitsFor64TargetsAndPromotesDespiteZeroWithinTolerance() throws Exception {
        Fake backend = new Fake(); backend.prediction = 0;
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("LSTM"), "debug", 1, backend)) {
            for (int i = 0; i < 350; i++) { model.observe("west", i, i * 60000L, 100); }
            assertFalse(events().stream().anyMatch(e -> e.optString("event").equals("PROMOTED")));
            model.observe("west", 350, 350 * 60000L, 100);
            assertTrue(hasEvent("QUALIFIED", 350)); assertTrue(hasEvent("PROMOTED", 350));
            model.finish();
        }
        JSONObject summary = new JSONObject(Files.readString(output.resolve("node_load_model_summary.json")));
        assertEquals(.2, summary.getJSONObject("quality_policy").getDouble("relative_tolerance"));
        assertEquals(0, summary.getJSONObject("quality_policy").getDouble("minimum_within_tolerance_percent"));
        assertTrue(summary.getBoolean("workflow_debug"));
        assertFalse(summary.getBoolean("resource_control"));
        assertTrue(Files.readAllLines(output.resolve("node_load_model_selection.csv")).stream().reduce((a, b) -> b).orElseThrow().contains(",LSTM,v0001,"));
    }

    @Test void debugStillRejectsAnInvalidForecastVector() throws Exception {
        Fake delegate = new Fake();
        NodeLoadLearning.Backend backend = new NodeLoadLearning.Backend() {
            @Override public JSONObject request(JSONObject request) throws org.json.JSONException {
                JSONObject reply = delegate.request(request);
                if (request.getString("op").equals("PREDICT")) { reply.getJSONArray("values").put(63, -1); }
                return reply;
            }
            @Override public void close() { }
        };
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("LSTM"), "debug", 1, backend)) {
            for (int i = 0; i < 286; i++) { model.observe("west", i, i * 60000L, 100); }
            assertThrows(java.io.IOException.class, () -> model.observe("west", 286, 286 * 60000L, 100));
        }
        assertEquals(1, Files.readAllLines(output.resolve("node_load_model_predictions.csv")).size());
    }

    @Test void seasonalComparatorNeverBecomesFallbackWhenBothServiceBaselinesFail() throws Exception {
        Fake delegate = new Fake();
        NodeLoadLearning.Backend backend = new NodeLoadLearning.Backend() {
            @Override public JSONObject request(JSONObject request) throws org.json.JSONException {
                JSONObject reply = delegate.request(request);
                if (!request.getString("model").equals("SeasonalNaive32")) {
                    reply.put("usable", false).put("values", new JSONArray());
                }
                return reply;
            }
            @Override public void close() { }
        };
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of(), "debug", 1, backend)) {
            for (int i = 0; i < 191; i++) { model.observe("west", i, i * 60000L, 100); }
            assertThrows(java.io.IOException.class, () -> model.observe("west", 191, 191 * 60000L, 100));
        }
        assertEquals(1, Files.readAllLines(output.resolve("node_load_model_selection.csv")).size());
    }

    @Test void rejectionExpandsWindowAndRequires64NewPointsBeforeRetry() throws Exception {
        Fake backend = new Fake(); backend.prediction = 0;
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("LSTM"), "candidate", 40, backend)) {
            for (int i = 0; i <= 413; i++) { model.observe("west", i, i * 60000L, 100); }
            assertTrue(hasEvent("REJECTED", 350));
            assertEquals(1, backend.requests.stream().filter(r -> r.optString("op").equals("TRAIN")).count());
            model.observe("west", 414, 414 * 60000L, 100); model.finish();
        }
        JSONObject second = backend.requests.stream().filter(r -> r.optString("op").equals("TRAIN")).skip(1).findFirst().orElseThrow();
        assertEquals("TRAIN", second.getString("op")); assertEquals(351, second.getInt("window_points"));
        assertEquals(414, second.getInt("origin_index"));
    }

    @Test void degradationFallsBackWithoutWaitingForTheEndOfTheForecastBlock() throws Exception {
        Fake backend = new Fake();
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("TCN"), "candidate", 40, backend)) {
            for (int i = 0; i <= 363; i++) { model.observe("west", i, i * 60000L, i <= 350 ? 100 : 1000); }
            assertTrue(hasEvent("DEGRADED", 363)); assertTrue(hasEvent("FALLBACK", 363));
            model.finish();
        }
        List<String> rows = Files.readAllLines(output.resolve("node_load_model_selection.csv"));
        assertTrue(rows.get(rows.size()-1).endsWith(",LR,online-v1,350,14,100.0"));
    }

    @Test void shortRunsRemainUntrainedAndDoNotResetMobilityLifecycle() throws Exception {
        LifecycleManager manager = LifecycleManager.getInstance();
        manager.registerCoordinator(new LifecycleCoordinator("HoldPosition", "mobility/existing", new LifecyclePolicy(64, 1, 1, 1, 1, 1, .2)));
        manager.activateBaseline("HoldPosition", "mobility/existing");
        Fake backend = new Fake();
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("LSTM"), "candidate", 40, backend)) {
            for (int i = 0; i < 124; i++) {
                model.observe("west", i, i * 60000L, 100);
                model.observe("east", i, i * 60000L, 0);
            }
            model.finish();
        }
        assertTrue(backend.requests.isEmpty());
        assertEquals("HoldPosition", manager.getActivePredictorName("mobility/existing"));
        JSONObject summary = new JSONObject(Files.readString(output.resolve("node_load_model_summary.json")));
        assertEquals(0, summary.getJSONArray("versions").length());
        assertEquals("LR", summary.getJSONObject("final_selected").getString("east"));
    }

    @Test void nodesHaveSeparateTrainingHistoriesAndInvalidSamplesAreRejected() throws Exception {
        Fake backend = new Fake();
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("LSTM"), "observe", 40, backend)) {
            for (int i = 0; i <= 286; i++) {
                model.observe("west", i, i * 60000L, 100);
                model.observe("east", i, i * 60000L, 1000);
            }
            List<JSONObject> trains = backend.requests.stream().filter(r -> r.optString("op").equals("TRAIN")).collect(java.util.stream.Collectors.toList());
            assertEquals(100, trains.get(0).getJSONArray("values").getDouble(0));
            assertEquals(1000, trains.get(1).getJSONArray("values").getDouble(0));
            assertThrows(IllegalArgumentException.class, () -> model.observe("west", 286, 286 * 60000L, 100));
            assertThrows(IllegalArgumentException.class, () -> model.observe("west", 288, 288 * 60000L, 100));
            assertThrows(IllegalArgumentException.class, () -> model.observe("west", 287, 287 * 60000L, Double.NaN));
            model.finish();
        }
    }

    @Test void selectedInputMatchesRecordedSelectionAcrossPromotionAndDegradation() throws Exception {
        Fake backend = new Fake();
        List<ForecastSnapshot> inputs = new ArrayList<>();
        int[] selectionsSeen = {0};
        String run = output.getFileName().toString();
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("TCN"), "candidate", 40, backend)) {
            model.setListener((kind, row) -> {
                if (kind.equals("SELECTION")) {
                    selectionsSeen[0]++;
                    assertEquals(ForecastSnapshot.Status.UPDATING, model.selectedForecast("west").status);
                }
            });
            for (int i = 0; i <= 363; i++) {
                model.observe("west", i, i * 60000L, i <= 350 ? 100 : 1000);
                ForecastSnapshot input = WorkloadForecastAdapter.read(model, run, "west", i * 60000L, 60000);
                if (i < 191) { assertEquals(ForecastSnapshot.Status.WARMING_UP, input.status); }
                else {
                    inputs.add(input);
                    assertEquals(i >= 350 && i < 363 ? "TCN" : "LR", input.prediction.orElseThrow().model);
                    assertEquals((i + 1L) * 60000, input.prediction.orElseThrow().targetMs);
                }
            }
            int requests = backend.requests.size();
            for (int i = 0; i < 5; i++) {
                ForecastSnapshot input = WorkloadForecastAdapter.read(model, run, "west", 363 * 60000L + 35000, 60000);
                assertEquals(350 * 60000L, input.prediction.orElseThrow().publishedAtMs);
                assertEquals(363 * 60000L, input.prediction.orElseThrow().selectedAtMs);
            }
            assertEquals(requests, backend.requests.size());
            assertEquals(inputs.size(), selectionsSeen[0]);
            model.finish();
            assertEquals(ForecastSnapshot.Status.SAMPLING_ENDED, model.selectedForecast("west").status);
        }
        List<String> rows = Files.readAllLines(output.resolve("node_load_model_selection.csv"));
        assertEquals(inputs.size() + 1, rows.size());
        for (int i = 0; i < inputs.size(); i++) {
            String[] row = rows.get(i + 1).split(",");
            ForecastSnapshot input = inputs.get(i);
            ForecastSnapshot.Prediction value = input.prediction.orElseThrow();
            assertEquals(row[0], input.runId);
            assertEquals(row[1], input.subjectId);
            assertEquals(Long.parseLong(row[3]), value.selectedAtMs);
            assertEquals(Long.parseLong(row[5]), value.targetMs);
            assertEquals(row[6], value.model);
            assertEquals(row[7], value.modelVersion);
            assertEquals(Long.parseLong(row[8]) * 60000, value.originMs);
            assertEquals(Double.parseDouble(row[10]), value.queuedBytes.orElseThrow());
        }
    }

    @Test void disabledUnobservedWarmupAndPerNodeZeroAreDistinct() throws Exception {
        try (NodeLoadLearning disabled = new NodeLoadLearning(output, List.of(), "candidate", 1, null)) {
            assertEquals(ForecastSnapshot.Status.DISABLED, disabled.selectedForecast("west").status);
        }
        Fake backend = new Fake();
        NodeLoadLearning model = new NodeLoadLearning(output, List.of(), "candidate", 1, backend);
        try (NodeLoadLearning ignored = model) {
            assertEquals(ForecastSnapshot.Status.NOT_OBSERVED, model.selectedForecast("west").status);
            for (int i = 0; i <= 191; i++) {
                backend.prediction = 100;
                model.observe("west", i, i * 60000L, 100);
                backend.prediction = 0;
                model.observe("east", i, i * 60000L, 0);
            }
            assertEquals(100, model.selectedForecast("west").prediction.orElseThrow().queuedBytes.orElseThrow());
            assertEquals(0, model.selectedForecast("east").prediction.orElseThrow().queuedBytes.orElseThrow());
            assertEquals(ForecastSnapshot.Status.NOT_OBSERVED, model.selectedForecast("absent").status);
        }
        assertEquals(ForecastSnapshot.Status.SAMPLING_ENDED, model.selectedForecast("west").status);
    }

    @Test void failedNewVectorDoesNotLeaveAnOldInputAvailable() throws Exception {
        Fake delegate = new Fake();
        NodeLoadLearning.Backend backend = new NodeLoadLearning.Backend() {
            @Override public JSONObject request(JSONObject request) throws org.json.JSONException {
                JSONObject reply = delegate.request(request);
                if (request.getInt("origin_index") == 255) { reply.getJSONArray("values").put(63, -1); }
                return reply;
            }
            @Override public void close() { }
        };
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of(), "candidate", 1, backend)) {
            for (int i = 0; i < 255; i++) { model.observe("west", i, i * 60000L, 100); }
            ForecastSnapshot earlier = model.selectedForecast("west");
            assertEquals(ForecastSnapshot.Status.AVAILABLE, earlier.status);
            assertThrows(java.io.IOException.class, () -> model.observe("west", 255, 255 * 60000L, 100));
            assertEquals(ForecastSnapshot.Status.FAILED, model.selectedForecast("west").status);
            assertTrue(model.selectedForecast("west").prediction.isEmpty());
            assertEquals(ForecastSnapshot.Status.AVAILABLE, earlier.status);
        }
    }

    @Test void inputReportsArimaWhenTheExistingBaselineSelectorFallsBack() throws Exception {
        Fake delegate = new Fake();
        NodeLoadLearning.Backend backend = new NodeLoadLearning.Backend() {
            @Override public JSONObject request(JSONObject request) throws org.json.JSONException {
                JSONObject reply = delegate.request(request);
                return request.getString("model").equals("LR")
                        ? reply.put("usable", false).put("values", new JSONArray()) : reply;
            }
            @Override public void close() { }
        };
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of(), "candidate", 1, backend)) {
            for (int i = 0; i <= 191; i++) { model.observe("west", i, i * 60000L, 100); }
            assertEquals("ARIMA", model.selectedForecast("west").prediction.orElseThrow().model);
            assertEquals("online-v1", model.selectedForecast("west").prediction.orElseThrow().modelVersion);
        }
    }
    @Test void controlPreferenceUsesActualIssuedFamilyWithoutRewritingLegacyService() throws Exception {
        Fake backend = new Fake();
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("GRU", "TCN"), "candidate", 1, backend)) {
            model.setControlModel("TCN");
            for (int i=0;i<350;i++) model.observe("west",i,i*60000L,100);
            assertEquals("LR",model.controlForecast("west").prediction.orElseThrow().model);
            assertEquals("PREFERRED_NOT_QUALIFIED_OR_UNAVAILABLE",model.controlForecast("west").selectionReason);
            model.observe("west",350,350*60000L,100);
            assertEquals("TCN",model.controlForecast("west").prediction.orElseThrow().model);
            assertEquals("GRU",model.selectedForecast("west").prediction.orElseThrow().model);
            assertEquals("v0001",model.controlForecast("west").prediction.orElseThrow().modelVersion);
            assertEquals(351*60000L,model.controlForecast("west").prediction.orElseThrow().targetMs);
            model.finish();
            assertEquals(ForecastSnapshot.Status.SAMPLING_ENDED,model.controlForecast("west").status);
        }
        assertEquals(351,Files.readAllLines(output.resolve("control-load-inputs/west.jsonl")).size());
    }

    @Test void disabledControlFamilyIsRejectedAndAbsentPreferenceWritesNoNewHistory() throws Exception {
        try (NodeLoadLearning model = new NodeLoadLearning(output, List.of("LSTM"), "candidate", 1, new Fake())) {
            assertThrows(IllegalArgumentException.class,()->model.setControlModel("GRU"));
            model.observe("west",0,0,100);
            assertSame(model.selectedForecast("west"),model.controlForecast("west"));
            assertFalse(Files.exists(output.resolve("control-load-inputs")));
        }
    }

}
