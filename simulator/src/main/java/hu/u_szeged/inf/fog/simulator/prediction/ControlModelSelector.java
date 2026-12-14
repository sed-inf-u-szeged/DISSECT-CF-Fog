package hu.u_szeged.inf.fog.simulator.prediction;

import java.io.BufferedWriter;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.OptionalLong;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Capacity-input selection. Only already-issued forecasts and matured targets enter scoring.
 * It does not change model training, device routes, offloading or historical decisions.
 * "auto" compares the most recent 64 common decision/target pairs. A preferred
 * neural family still needs qualification; unavailable/unqualified choices fall back.
 */
public final class ControlModelSelector implements AutoCloseable {
    public static final List<String> NEURAL = Arrays.asList("LSTM", "TCN", "GRU", "PatchTST");
    private static final long STEP = 60000;
    private final ForecastSnapshot.Kind kind;
    private final String run, subject, preferred;
    private final List<String> baselines;
    private final double minimumHits, tolerance;
    private final BufferedWriter writer;
    private long horizon = STEP;
    private double maximumSpeed;
    private boolean guarded;
    private final Map<String, ArrayDeque<Error>> history = new LinkedHashMap<>();
    private List<ForecastSnapshot> pending = new ArrayList<>();
    private long previous = -1;
    private int sequence;
    private boolean ended;
    private ForecastSnapshot selected;

    private static final class Error {
        final long target;
        final double error;
        final boolean hit;
        Error(long t, double e, boolean h) { target = t; error = e; hit = h; }
    }
    private static String key(ForecastSnapshot value) {
        var p = value.prediction.orElseThrow(); return p.model + "@" + p.modelVersion;
    }
    private static final class Score {
        final ForecastSnapshot forecast;
        final double rmse, mae, hits;
        boolean eligible;
        Score(ForecastSnapshot f, ArrayDeque<Error> errors) {
            forecast = f;
            double a = 0, s = 0, h = 0;
            for (Error e : errors) { a += e.error; s += e.error * e.error; if (e.hit) h++; }
            rmse = Math.sqrt(s / 64); mae = a / 64; hits = h * 100 / 64;
        }
    }

    public ControlModelSelector(ForecastSnapshot.Kind kind, String run, String subject,
            String preferred, String loadProfile, Path file) throws IOException {
        this.kind = kind; this.run = run; this.subject = subject; this.preferred = preferred;
        baselines = kind == ForecastSnapshot.Kind.POSITION
                ? Arrays.asList("HoldPosition", "ConstantVelocity", "IMM/Kalman")
                : Arrays.asList("LR", "ARIMA", "SeasonalNaive32");
        require("auto".equals(preferred) || baselines.contains(preferred) || NEURAL.contains(preferred),
                "Unknown control model");
        require(Arrays.asList("candidate", "debug", "observe").contains(loadProfile), "Unknown load quality profile");
        minimumHits = "candidate".equals(loadProfile) ? 80 : 0;
        tolerance = "observe".equals(loadProfile) ? .10 : .20;
        Files.createDirectories(file.getParent());
        writer = Files.newBufferedWriter(file, StandardOpenOption.CREATE_NEW);
        selected = ForecastSnapshot.unavailable(kind, run, subject, ForecastSnapshot.Status.NOT_OBSERVED, OptionalLong.empty());
    }

    public ForecastSnapshot snapshot() { return selected; }

    /** New-run policy. Old constructor and v1 recordings keep their original semantics. */
    public ControlModelSelector(ForecastSnapshot.Kind kind, String run, String subject,
            String preferred, String loadProfile, Path file, long horizonMs, double maximumSpeedMps) throws IOException {
        this(kind, run, subject, preferred, loadProfile, validatedFile(file, horizonMs, maximumSpeedMps));
        horizon = horizonMs; maximumSpeed = maximumSpeedMps; guarded = true;
    }

    private static Path validatedFile(Path file, long horizonMs, double maximumSpeedMps) {
        require(horizonMs >= STEP && horizonMs <= 64 * STEP && horizonMs % STEP == 0
                && Double.isFinite(maximumSpeedMps) && maximumSpeedMps >= 0 && maximumSpeedMps <= 50,
                "Invalid control horizon/speed bound");
        return file;
    }

    /** Called once per real sample, after all candidate replies for this sample are validated. */
    public void observe(long now, double[] actual, List<ForecastSnapshot> candidates, boolean allowForecast)
            throws IOException, JSONException {
        require(!ended && now >= 0 && (previous < 0 || now == previous + STEP), "Control selection sample order differs");
        validateValue(actual);
        for (ForecastSnapshot forecast : pending) {
            var p = forecast.prediction.orElseThrow();
            require(p.targetMs >= now, "Control candidate target was not observed");
            if (p.targetMs > now) continue;
            double error = error(value(forecast), actual);
            ArrayDeque<Error> errors = history.computeIfAbsent(key(forecast), unused -> new ArrayDeque<>());
            errors.addLast(new Error(now, error, kind == ForecastSnapshot.Kind.QUEUED_BYTES && error <= Math.max(.10, tolerance * actual[0])));
            if (errors.size() > (guarded ? 256 : 64)) errors.removeFirst();
        }
        pending.removeIf(f -> f.prediction.orElseThrow().targetMs == now);
        List<ForecastSnapshot> sources = candidates;
        List<ForecastSnapshot> accepted = new ArrayList<>();
        JSONArray rejected = new JSONArray();
        Map<String, ForecastSnapshot> available = new LinkedHashMap<>();
        java.util.Set<String> identities = new java.util.HashSet<>();
        for (ForecastSnapshot f : candidates) {
            require(allowForecast && f.status == ForecastSnapshot.Status.AVAILABLE && f.kind == kind
                    && f.runId.equals(run) && f.subjectId.equals(subject), "Control candidate identity differs");
            var p = f.prediction.orElseThrow();
            require(p.selectedAtMs == now && p.targetMs == now + (kind == ForecastSnapshot.Kind.POSITION ? STEP : horizon) && p.originMs <= now,
                    "Control candidate time differs");
            require(NEURAL.contains(p.model) || baselines.contains(p.model), "Unsupported control candidate");
            require(identities.add(key(f)), "Duplicate control candidate version");
            validateValue(value(f));
            if (kind == ForecastSnapshot.Kind.POSITION) {
                var anchor = p.observedPosition.orElseThrow();
                require(error(new double[]{anchor.latitudeDegrees, anchor.longitudeDegrees}, actual) < 1e-6,
                        "Control candidate anchor differs from observed position");
                if (guarded) {
                    double limit = maximumSpeed * STEP / 1000.0 * 1.05 + 1.0;
                    if (error(value(f), actual) > limit) {
                        rejected.put(new JSONObject().put("candidate", record(f))
                                .put("reason", "EXCEEDS_SCENARIO_TRAVEL_BOUND").put("limit_meters", limit));
                        continue;
                    }
                    try { f = f.extendPosition(horizon); }
                    catch (IllegalArgumentException ex) {
                        rejected.put(new JSONObject().put("candidate", record(f))
                                .put("reason", "EXTENDED_POSITION_OUTSIDE_GPS_RANGE"));
                        continue;
                    }
                }
            }
            available.put(key(f), f); accepted.add(f);
        }
        candidates = accepted;
        // Forget superseded model versions. No unbounded history across long runs/devices.
        if (guarded) history.entrySet().removeIf(e -> e.getValue().isEmpty()
                || e.getValue().getLast().target < now - 256 * STEP);
        else history.keySet().removeIf(k -> !available.containsKey(k));
        // Multi-step vectors can have short end-of-block gaps. Compare the same
        // 64 observed target times, not 64 assumed consecutive samples or future labels.
        java.util.SortedSet<Long> common = null;
        if (guarded) for (ForecastSnapshot f : candidates) {
            ArrayDeque<Error> errors = history.get(key(f));
            if (errors == null || errors.size() < 64 || errors.getLast().target < now - horizon) continue;
            java.util.SortedSet<Long> targets = new java.util.TreeSet<>();
            for (Error e : errors) targets.add(e.target);
            if (common == null) common = targets; else common.retainAll(targets);
        }
        if (common == null) common = new java.util.TreeSet<>();
        while (common.size() > 64) common.remove(common.first());
        List<Score> scores = new ArrayList<>();
        for (ForecastSnapshot f : candidates) {
            ArrayDeque<Error> errors = history.get(key(f));
            if (guarded && errors != null && common.size() == 64) {
                ArrayDeque<Error> matched = new ArrayDeque<>();
                for (Error e : errors) if (common.contains(e.target)) matched.add(e);
                if (matched.size() == 64) scores.add(new Score(f, matched));
            } else if (!guarded && errors != null && errors.size() == 64 && errors.getFirst().target == now - 63 * STEP
                    && errors.getLast().target == now) scores.add(new Score(f, errors));
        }
        Comparator<Score> rank = Comparator.comparingDouble((Score s) -> s.rmse)
                .thenComparingDouble(s -> s.mae).thenComparingInt(s -> priority(s.forecast))
                .thenComparing(s -> key(s.forecast));
        Score reference = scores.stream().filter(s -> baselines.contains(s.forecast.prediction.orElseThrow().model))
                .min(rank).orElse(null);
        for (Score score : scores) {
            String method = score.forecast.prediction.orElseThrow().model;
            score.eligible = baselines.contains(method) || (reference != null
                    && (kind == ForecastSnapshot.Kind.POSITION
                    ? score.rmse < reference.rmse && score.mae <= reference.mae
                    : score.hits >= minimumHits));
        }
        ForecastSnapshot chosen = null;
        String reason;
        if (!allowForecast) { reason = "SAMPLING_ENDED"; ended = true; }
        else if (!"auto".equals(preferred) && baselines.contains(preferred) && available.values().stream().anyMatch(f -> f.prediction.orElseThrow().model.equals(preferred))) {
            chosen = available.values().stream().filter(f -> f.prediction.orElseThrow().model.equals(preferred)).findFirst().orElseThrow(); reason = "PREFERRED_BASELINE";
        } else if (!"auto".equals(preferred)) {
            chosen = scores.stream().filter(s -> s.eligible && s.forecast.prediction.orElseThrow().model.equals(preferred))
                    .min(rank).map(s -> s.forecast).orElse(null);
            reason = chosen == null ? "PREFERRED_NOT_QUALIFIED_OR_UNAVAILABLE" : "PREFERRED_QUALIFIED";
        } else {
            chosen = scores.stream().filter(s -> s.eligible).min(rank).map(s -> s.forecast).orElse(null);
            reason = chosen == null ? "BASELINE_WARMUP" : "BEST_MATURED_COMMON_WINDOW";
        }
        if (chosen == null && allowForecast) {
            chosen = reference == null ? candidates.stream().filter(f -> baselines.contains(f.prediction.orElseThrow().model)).min(Comparator.comparingInt(this::priority)).orElse(null)
                    : reference.forecast;
        }
        selected = chosen == null ? ForecastSnapshot.unavailable(kind, run, subject,
                allowForecast ? ForecastSnapshot.Status.WARMING_UP : ForecastSnapshot.Status.SAMPLING_ENDED, OptionalLong.of(now)) : chosen;
        selected = selected.withControlSelection(preferred, reason);
        JSONArray options = new JSONArray(), compared = new JSONArray();
        for (ForecastSnapshot f : candidates) options.put(record(f));
        for (Score s : scores) compared.put(new JSONObject().put("model", s.forecast.prediction.orElseThrow().model)
                .put("version", s.forecast.prediction.orElseThrow().modelVersion).put("matched", 64)
                .put("rmse", s.rmse).put("mae", s.mae).put("within_tolerance_percent", kind == ForecastSnapshot.Kind.QUEUED_BYTES ? s.hits : JSONObject.NULL).put("eligible", s.eligible));
        JSONObject row = new JSONObject().put("schema_version", 1).put("policy", "capacity-input-v1")
                .put("run_id", run).put("subject_id", subject).put("kind", kind.name()).put("sequence", ++sequence)
                .put("at_ms", now).put("preferred", preferred).put("actual", new JSONArray(actual))
                .put("allow_forecast", allowForecast).put("minimum_hits_percent", minimumHits).put("relative_tolerance", tolerance)
                .put("candidates", options).put("scores", compared).put("reason", reason)
                .put("selected", chosen == null ? JSONObject.NULL : record(chosen));
        if (guarded) {
            JSONArray raw = new JSONArray();
            for (ForecastSnapshot f : sources) raw.put(record(f));
            row.put("policy", "capacity-input-v2").put("horizon_ms", horizon)
                    .put("maximum_speed_m_s", maximumSpeed).put("source_candidates", raw).put("rejected", rejected)
                    .put("common_targets_ms", new JSONArray(common));
        }
        writer.write(row.toString()); writer.newLine(); writer.flush();
        pending.addAll(candidates); previous = now;
    }

    private int priority(ForecastSnapshot value) {
        int index = baselines.indexOf(value.prediction.orElseThrow().model);
        return index < 0 ? baselines.size() : index;
    }
    private void validateValue(double[] value) {
        require(value != null && value.length == (kind == ForecastSnapshot.Kind.POSITION ? 2 : 1)
                && Arrays.stream(value).allMatch(Double::isFinite), "Invalid control forecast value");
        if (kind == ForecastSnapshot.Kind.POSITION) require(Math.abs(value[0]) <= 90 && Math.abs(value[1]) <= 180, "Invalid GPS");
        else require(value[0] >= 0, "Negative queue");
    }
    private double error(double[] predicted, double[] actual) {
        if (kind == ForecastSnapshot.Kind.QUEUED_BYTES) return Math.abs(predicted[0] - actual[0]);
        double a = Math.toRadians(predicted[0]), b = Math.toRadians(actual[0]);
        double h = Math.pow(Math.sin((b - a) / 2), 2)
                + Math.cos(a) * Math.cos(b) * Math.pow(Math.sin(Math.toRadians(actual[1] - predicted[1]) / 2), 2);
        return 2 * 6378137 * Math.asin(Math.sqrt(Math.max(0, Math.min(1, h))));
    }
    private static double[] value(ForecastSnapshot f) {
        var p = f.prediction.orElseThrow();
        if (f.kind == ForecastSnapshot.Kind.QUEUED_BYTES) return new double[]{p.queuedBytes.orElseThrow()};
        var point = p.predictedPosition.orElseThrow(); return new double[]{point.latitudeDegrees, point.longitudeDegrees};
    }
    private static JSONObject record(ForecastSnapshot f) throws JSONException {
        var p = f.prediction.orElseThrow();
        JSONObject result = new JSONObject().put("model", p.model).put("version", p.modelVersion).put("origin_ms", p.originMs)
                .put("target_ms", p.targetMs).put("selected_at_ms", p.selectedAtMs).put("value", new JSONArray(value(f)));
        if (p.derivation != null) {
            var source = p.sourcePredictedPosition.orElseThrow();
            result.put("derivation", p.derivation).put("source_target_ms", p.sourceTargetMs.orElseThrow())
                    .put("source_value", new JSONArray(new double[]{source.latitudeDegrees, source.longitudeDegrees}));
        }
        return result;
    }
    private static void require(boolean valid, String message) { if (!valid) throw new IllegalArgumentException(message); }
    @Override public void close() throws IOException { writer.close(); }
}
