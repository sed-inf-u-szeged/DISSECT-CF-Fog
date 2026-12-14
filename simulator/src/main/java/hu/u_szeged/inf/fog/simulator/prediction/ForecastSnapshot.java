package hu.u_szeged.inf.fog.simulator.prediction;

import java.util.Objects;
import java.util.Optional;
import java.util.OptionalDouble;
import java.util.OptionalLong;

/**
 * Immutable copy of a system-selected prediction, not a candidate or UI selection.
 * All times are simulation milliseconds. This is a live input, not a history store:
 * a later snapshot cannot answer an earlier decision by looking into the future.
 */
public final class ForecastSnapshot {
    public enum Kind { POSITION, QUEUED_BYTES }
    public enum Status {
        AVAILABLE, NOT_OBSERVED, WARMING_UP, UPDATING, DISABLED, SAMPLING_ENDED, FAILED,
        AFTER_CUTOFF, EXPIRED, OUTSIDE_HORIZON, IDENTITY_MISMATCH
    }

    public final Kind kind;
    public final String runId;
    /** Device ID for POSITION; node ID for QUEUED_BYTES. */
    public final String subjectId;
    public final Status status;
    public final OptionalLong sourceTimeMs;
    /** Present only when status is AVAILABLE. Missing never means zero demand. */
    public final Optional<Prediction> prediction;
    public final String controlPreference;
    public final String selectionReason;

    private ForecastSnapshot(Kind kind, String runId, String subjectId, Status status,
            OptionalLong sourceTime, Prediction prediction) {
        this(kind, runId, subjectId, status, sourceTime, prediction, null, null);
    }

    private ForecastSnapshot(Kind kind, String runId, String subjectId, Status status,
            OptionalLong sourceTime, Prediction prediction, String preference, String reason) {
        this.kind = Objects.requireNonNull(kind);
        this.runId = identity(runId);
        this.subjectId = identity(subjectId);
        this.status = Objects.requireNonNull(status);
        sourceTimeMs = Objects.requireNonNull(sourceTime);
        if (sourceTime.isPresent() && sourceTime.getAsLong() < 0) {
            throw new IllegalArgumentException("Negative source time");
        }
        this.prediction = Optional.ofNullable(prediction);
        controlPreference = preference;
        selectionReason = reason;
    }

    public ForecastSnapshot withControlSelection(String preference, String reason) {
        return new ForecastSnapshot(kind, runId, subjectId, status, sourceTimeMs,
                prediction.orElse(null), identity(preference), identity(reason));
    }

    public static ForecastSnapshot unavailable(Kind kind, String run, String subject,
            Status status, OptionalLong sourceTime) {
        if (status == Status.AVAILABLE) { throw new IllegalArgumentException("Available requires a prediction"); }
        return new ForecastSnapshot(kind, run, subject, status, sourceTime, null);
    }

    /** The observed position belongs to originMs, not to an arbitrary later replay time. */
    public static ForecastSnapshot position(String run, String device, String model, String version,
            String predictor, long originMs, long targetMs, Point observed, Point predicted) {
        Prediction value = new Prediction(model, version, predictor, originMs, originMs, originMs, targetMs,
                Optional.of(Objects.requireNonNull(observed)), Optional.of(Objects.requireNonNull(predicted)),
                OptionalDouble.empty());
        return new ForecastSnapshot(Kind.POSITION, run, device, Status.AVAILABLE, OptionalLong.of(originMs), value);
    }

    /**
     * The current workload producer publishes synchronously at the vector origin,
     * then selects a target from that vector on each later sample. These times differ.
     * Queue bytes are waiting input, NOT arrivals, running work or capacity.
     */
    public static ForecastSnapshot queue(String run, String node, String model, String version,
            String predictor, long originMs, long selectedAtMs, long targetMs, double bytes) {
        if (!Double.isFinite(bytes) || bytes < 0) { throw new IllegalArgumentException("Invalid queue forecast"); }
        Prediction value = new Prediction(model, version, predictor, originMs, originMs, selectedAtMs, targetMs,
                Optional.empty(), Optional.empty(), OptionalDouble.of(bytes));
        return new ForecastSnapshot(Kind.QUEUED_BYTES, run, node, Status.AVAILABLE,
                OptionalLong.of(selectedAtMs), value);
    }

    /** Control-only constant-displacement extension; never presented as native model output. */
    public ForecastSnapshot extendPosition(long horizonMs) {
        Prediction p = prediction.orElseThrow();
        if (kind != Kind.POSITION || p.originMs != p.selectedAtMs || horizonMs < p.targetMs - p.originMs) {
            throw new IllegalArgumentException("Invalid control position extension");
        }
        if (horizonMs == p.targetMs - p.originMs) return this;
        Point a = p.observedPosition.orElseThrow(), b = p.predictedPosition.orElseThrow();
        double ratio = (double) horizonMs / (p.targetMs - p.originMs);
        Point extended = new Point(a.latitudeDegrees + ratio * (b.latitudeDegrees - a.latitudeDegrees),
                a.longitudeDegrees + ratio * (b.longitudeDegrees - a.longitudeDegrees));
        Prediction value = new Prediction(p.model, p.modelVersion, p.predictorName, p.originMs,
                p.publishedAtMs, p.selectedAtMs, p.originMs + horizonMs, p.observedPosition,
                Optional.of(extended), OptionalDouble.empty(), "LINEAR_DISPLACEMENT_EXTENSION",
                OptionalLong.of(p.targetMs), p.predictedPosition);
        return new ForecastSnapshot(kind, runId, subjectId, status, sourceTimeMs, value);
    }

    /** Valid only for strictly future targets within the requested decision horizon. */
    public ForecastSnapshot at(String expectedRun, String expectedSubject, long decisionMs, long horizonMs) {
        if (decisionMs < 0 || horizonMs <= 0) { throw new IllegalArgumentException("Invalid decision window"); }
        if (!runId.equals(expectedRun) || !subjectId.equals(expectedSubject)) {
            return withoutPrediction(Status.IDENTITY_MISMATCH);
        }
        if (sourceTimeMs.isPresent() && sourceTimeMs.getAsLong() > decisionMs) {
            return withoutPrediction(Status.AFTER_CUTOFF);
        }
        if (status != Status.AVAILABLE) { return this; }
        Prediction value = prediction.orElseThrow();
        if (value.targetMs <= decisionMs) { return withoutPrediction(Status.EXPIRED); }
        if (value.targetMs - decisionMs > horizonMs) { return withoutPrediction(Status.OUTSIDE_HORIZON); }
        return this;
    }

    private ForecastSnapshot withoutPrediction(Status reason) {
        return new ForecastSnapshot(kind, runId, subjectId, reason, sourceTimeMs, null, controlPreference, selectionReason);
    }

    private static String identity(String text) {
        if (text == null || text.isBlank()) { throw new IllegalArgumentException("Missing identity"); }
        return text;
    }

    public static final class Point {
        public final double latitudeDegrees;
        public final double longitudeDegrees;

        public Point(double latitude, double longitude) {
            if (!Double.isFinite(latitude) || !Double.isFinite(longitude)
                    || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
                throw new IllegalArgumentException("Invalid position");
            }
            latitudeDegrees = latitude;
            longitudeDegrees = longitude;
        }
    }

    public static final class Prediction {
        public final String model;
        /** Kept exactly as recorded; the mobility HoldPosition version is an empty string. */
        public final String modelVersion;
        public final String predictorName;
        public final long originMs;
        public final long publishedAtMs;
        public final long selectedAtMs;
        public final long targetMs;
        public final Optional<Point> observedPosition;
        public final Optional<Point> predictedPosition;
        public final OptionalDouble queuedBytes;
        public final String derivation;
        public final OptionalLong sourceTargetMs;
        public final Optional<Point> sourcePredictedPosition;

        private Prediction(String model, String version, String predictor, long origin, long published,
                long selected, long target, Optional<Point> observed, Optional<Point> predicted,
                OptionalDouble queuedBytes) {
            this(model, version, predictor, origin, published, selected, target, observed, predicted,
                    queuedBytes, null, OptionalLong.empty(), Optional.empty());
        }

        private Prediction(String model, String version, String predictor, long origin, long published,
                long selected, long target, Optional<Point> observed, Optional<Point> predicted,
                OptionalDouble queuedBytes, String derivation, OptionalLong sourceTarget, Optional<Point> sourcePosition) {
            if (origin < 0 || published < origin || selected < published || target <= selected) {
                throw new IllegalArgumentException("Non-causal prediction times");
            }
            this.model = identity(model);
            modelVersion = Objects.requireNonNull(version);
            predictorName = identity(predictor);
            originMs = origin;
            publishedAtMs = published;
            selectedAtMs = selected;
            targetMs = target;
            observedPosition = observed;
            predictedPosition = predicted;
            this.queuedBytes = queuedBytes;
            this.derivation = derivation;
            sourceTargetMs = sourceTarget;
            sourcePredictedPosition = sourcePosition;
        }
    }
}
