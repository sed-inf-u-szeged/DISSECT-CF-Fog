package hu.u_szeged.inf.fog.simulator.prediction.mobility;

import hu.mta.sztaki.lpds.cloud.simulator.DeferredEvent;
import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.Map;
import org.json.JSONObject;

/** Focused finish-state checks; intentionally no training, task execution or network simulation. */
public final class BrokerCompletionBoundaryCheck {
    private static void require(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static Field field(Class<?> type, String name) throws Exception {
        Field f = type.getDeclaredField(name); f.setAccessible(true); return f;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(PredictiveBrokerWarmup warmup, String name) throws Exception {
        return (Map<String, Object>) field(PredictiveBrokerWarmup.class, name).get(warmup);
    }

    private static void connection(PredictiveBrokerWarmup warmup, String id, long start, long closed, long count) throws Exception {
        Class<?> type = Class.forName(PredictiveBrokerWarmup.class.getName() + "$Connection");
        Constructor<?> ctor = type.getDeclaredConstructor(); ctor.setAccessible(true);
        Object c = ctor.newInstance();
        field(type, "connectedOnce").setBoolean(c, true);
        field(type, "gapStart").setLong(c, start);
        field(type, "disconnectedMs").setLong(c, closed);
        field(type, "gaps").setLong(c, count);
        map(warmup, "connections").put(id, c);
    }

    private static void endClock() {
        new DeferredEvent(20) { @Override protected void eventAction() {} };
        Timed.simulateUntilLastEvent();
    }

    private static JSONObject summary(Path output) throws Exception {
        return new JSONObject(Files.readString(output.resolve("broker_orchestration_summary.json")));
    }

    private static void expectUnsettled(PredictiveBrokerWarmup warmup, Path output) throws Exception {
        try { warmup.finish(); throw new AssertionError("Unsettled state was accepted"); }
        catch (IllegalStateException expected) {
            require(expected.getMessage().contains("Unsettled"), "Unexpected failure: " + expected);
            require(!Files.exists(output.resolve("broker_orchestration_summary.json")), "Published a false completed summary");
        }
    }

    public static void runAll(Path root) throws Exception {
        Files.createDirectories(root);
        Timed.resetTimed();
        Path open = Files.createDirectory(root.resolve("open-gap"));
        try (PredictiveBrokerWarmup w = new PredictiveBrokerWarmup(open, "reactive", Collections.emptyList(), 10)) {
            connection(w, "0", 8, 3, 2);
            endClock(); long end = Timed.getFireCount(); w.finish();
            JSONObject s = summary(open), d = s.getJSONObject("devices").getJSONObject("0");
            require(s.getLong("disconnected_ms") == 3 + end - 8 && s.getInt("open_gap_count") == 1,
                    "Open terminal gap must be included without a reconnect");
            require(d.getLong("open_gap_start_ms") == 8 && d.getLong("open_gap_disconnected_ms") == end - 8,
                    "Open interval evidence missing");
            String trace = Files.readString(open.resolve("broker_orchestration_events.jsonl"));
            require(trace.contains("CONNECTION_OBSERVATION_END") && !trace.contains("\"event\":\"CONNECTION\""),
                    "A cutoff must not be a fabricated connection event");
        }
        System.out.println("PASS: open_terminal_gap_is_censored");

        Timed.resetTimed();
        Path closed = Files.createDirectory(root.resolve("closed-gap"));
        try (PredictiveBrokerWarmup w = new PredictiveBrokerWarmup(closed, "reactive", Collections.emptyList(), 10)) {
            connection(w, "0", -1, 7, 1); endClock(); w.finish();
            JSONObject s = summary(closed), d = s.getJSONObject("devices").getJSONObject("0");
            require(s.getLong("disconnected_ms") == 7 && s.getInt("open_gap_count") == 0
                    && d.isNull("open_gap_start_ms"), "Closed gap totals changed");
        }
        System.out.println("PASS: recovered_gap_keeps_original_totals");

        Timed.resetTimed();
        Path boundary = Files.createDirectory(root.resolve("boundary-gap"));
        try (PredictiveBrokerWarmup w = new PredictiveBrokerWarmup(boundary, "reactive", Collections.emptyList(), 10)) {
            endClock(); connection(w, "0", Timed.getFireCount(), 0, 1); w.finish();
            JSONObject s = summary(boundary);
            require(s.getInt("open_gap_count") == 1 && s.getLong("disconnected_ms") == 0,
                    "Zero-duration open gap was lost");
        }
        System.out.println("PASS: exact_cutoff_boundary");

        Timed.resetTimed();
        Path mixed = Files.createDirectory(root.resolve("hundred-devices"));
        try (PredictiveBrokerWarmup w = new PredictiveBrokerWarmup(mixed, "reactive", Collections.emptyList(), 10)) {
            for (int i = 0; i < 100; i++) connection(w, "" + i, i % 2 == 0 ? 8 : -1, 3, i % 2 == 0 ? 2 : 1);
            endClock(); long end = Timed.getFireCount(); w.finish(); JSONObject s = summary(mixed);
            require(s.getJSONObject("devices").length() == 100 && s.getInt("open_gap_count") == 50
                    && s.getLong("disconnected_ms") == 300 + 50 * (end - 8), "Mixed-device totals differ");
        }
        System.out.println("PASS: hundred_device_finish_aggregation");

        Timed.resetTimed();
        Path pending = Files.createDirectory(root.resolve("pending-upload"));
        try (PredictiveBrokerWarmup w = new PredictiveBrokerWarmup(pending, "reactive", Collections.emptyList(), 10)) {
            endClock(); map(w, "pendingUploads").put("unfinished", null); expectUnsettled(w, pending);
        }
        System.out.println("PASS: pending_upload_remains_failure");

        Timed.resetTimed();
        Path lease = Files.createDirectory(root.resolve("pending-lease"));
        try (PredictiveBrokerWarmup w = new PredictiveBrokerWarmup(lease, "cv-prewarm", Collections.emptyList(), 10)) {
            endClock(); map(w, "leases").put("0", null); expectUnsettled(w, lease); map(w, "leases").clear();
        }
        System.out.println("PASS: pending_lease_remains_failure");

        Timed.resetTimed();
        Path energy = Files.createDirectory(root.resolve("unfinished-energy"));
        try (PredictiveBrokerWarmup w = new PredictiveBrokerWarmup(energy, "reactive", Collections.emptyList(), 10)) {
            expectUnsettled(w, energy);
        }
        System.out.println("PASS: unfinished_energy_window_remains_failure");

        Timed.resetTimed();
        Path invalid = Files.createDirectory(root.resolve("invalid-gap"));
        try (PredictiveBrokerWarmup w = new PredictiveBrokerWarmup(invalid, "reactive", Collections.emptyList(), 10)) {
            endClock(); connection(w, "0", Timed.getFireCount() + 1, 0, 1);
            try { w.finish(); throw new AssertionError("Future gap accepted"); }
            catch (IllegalStateException expected) {
                require(expected.getMessage().contains("Invalid device connection interval"), "Wrong interval failure");
            }
        }
        Timed.resetTimed();
        System.out.println("PASS: invalid_connection_interval_rejected");
        System.out.println("BROKER_COMPLETION_BOUNDARY_OK: 8 groups");
    }

    public static void main(String[] args) throws Exception {
        runAll(args.length == 0 ? Files.createTempDirectory("broker-completion-") : Path.of(args[0]));
    }
}
