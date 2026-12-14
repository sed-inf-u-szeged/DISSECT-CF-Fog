package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Point;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Prediction;
import hu.u_szeged.inf.fog.simulator.prediction.mobility.MobilityLifecycleAdapter;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.OptionalDouble;
import java.util.Set;

/**
 * Read-only, single-target mobility signal. Coverage is geometry; an estimated
 * connection additionally assumes the observed service readiness stays unchanged.
 * It neither wakes a broker nor changes a connection, queue, or resource allocation.
 */
public final class MobilityForecastAdapter {
    private MobilityForecastAdapter() { }

    public enum Geometry { ENTER, LEAVE, STAY, OUTSIDE, UNCERTAIN, NOT_APPLICABLE }
    public enum ConnectionStatus {
        ESTIMATED, NONE_COVERED, SERVICE_NOT_READY, UNKNOWN_COVERAGE, BOUNDARY,
        STALE_NODE_STATE, UNKNOWN_CONNECTION, FORECAST_UNAVAILABLE
    }
    public enum Change { CONNECT, SWITCH, STAY, DISCONNECT, NONE, UNKNOWN }

    /** Node and application identities are kept separate to avoid name collisions. */
    public static final class ServiceId {
        public final String nodeId;
        public final String applicationId;

        public ServiceId(String nodeId, String applicationId) {
            if (nodeId == null || nodeId.isBlank() || applicationId == null || applicationId.isBlank()) {
                throw new IllegalArgumentException("Missing service identity");
            }
            this.nodeId = nodeId;
            this.applicationId = applicationId;
        }

        @Override public boolean equals(Object other) {
            if (!(other instanceof ServiceId)) { return false; }
            ServiceId id = (ServiceId) other;
            return nodeId.equals(id.nodeId) && applicationId.equals(id.applicationId);
        }
        @Override public int hashCode() { return Objects.hash(nodeId, applicationId); }
    }

    /** Empty service means observed disconnected, not unknown connection data. */
    public static final class ConnectionObservation {
        public final String runId;
        public final String deviceId;
        public final long observedAtMs;
        public final Optional<ServiceId> service;

        public ConnectionObservation(String runId, String deviceId, long observedAtMs, Optional<ServiceId> service) {
            if (runId == null || runId.isBlank() || deviceId == null || deviceId.isBlank() || observedAtMs < 0) {
                throw new IllegalArgumentException("Invalid connection observation");
            }
            this.runId = runId;
            this.deviceId = deviceId;
            this.observedAtMs = observedAtMs;
            this.service = Objects.requireNonNull(service);
        }
    }

    /** Copied S01/S02 state; pass services in Application.allApplications order. */
    public static final class Service {
        public final ServiceId id;
        public final NodeStateSnapshot node;
        public final NodeStateSnapshot.ApplicationState application;

        public Service(NodeStateSnapshot node, String applicationId) {
            this.node = Objects.requireNonNull(node);
            application = node.applications.stream().filter(a -> a.applicationId.equals(applicationId))
                    .findFirst().orElseThrow(() -> new IllegalArgumentException("Application missing from node"));
            id = new ServiceId(node.nodeId, applicationId);
        }
    }

    public static final class Signal {
        public final ServiceId service;
        /** Point-to-point coverage change, not a measured crossing or connection event. */
        public final Geometry geometry;
        public final OptionalDouble distanceAtTargetMeters;
        /** Positive is inside; empty for unbounded or unknown coverage. */
        public final OptionalDouble boundaryClearanceMeters;

        private Signal(ServiceId service, Geometry geometry, OptionalDouble distance, OptionalDouble clearance) {
            this.service = service;
            this.geometry = geometry;
            distanceAtTargetMeters = distance;
            boundaryClearanceMeters = clearance;
        }
    }

    public static final class Result {
        public final ForecastSnapshot forecast;
        public final long decisionMs;
        public final List<Signal> coverage;
        public final ConnectionStatus connectionStatus;
        /** At most ONE service, even when multiple coverage areas overlap. */
        public final Optional<ServiceId> estimatedConnection;
        public final Change change;

        private Result(ForecastSnapshot forecast, long decisionMs, List<Signal> coverage,
                ConnectionStatus status, Optional<ServiceId> connection, Change change) {
            this.forecast = forecast;
            this.decisionMs = decisionMs;
            this.coverage = List.copyOf(coverage);
            connectionStatus = status;
            estimatedConnection = connection;
            this.change = change;
        }
    }

    public static Result read(MobilityLifecycleAdapter source, String runId, String deviceId,
            long decisionMs, long horizonMs, Optional<ConnectionObservation> current,
            List<Service> servicesInNativeOrder, double boundaryMarginMeters) {
        return read(source.selectedForecast(), runId, deviceId, decisionMs, horizonMs,
                current, servicesInNativeOrder, boundaryMarginMeters);
    }

    public static Result read(ForecastSnapshot source, String runId, String deviceId,
            long decisionMs, long horizonMs, Optional<ConnectionObservation> current,
            List<Service> servicesInNativeOrder, double boundaryMarginMeters) {
        if (source.kind != ForecastSnapshot.Kind.POSITION || !Double.isFinite(boundaryMarginMeters)
                || boundaryMarginMeters < 0) { throw new IllegalArgumentException("Invalid mobility input"); }
        Objects.requireNonNull(current);
        ForecastSnapshot forecast = source.at(runId, deviceId, decisionMs, horizonMs);
        List<Service> services = List.copyOf(servicesInNativeOrder);
        Set<ServiceId> ids = new HashSet<>();
        for (Service service : services) {
            if (!ids.add(service.id)) { throw new IllegalArgumentException("Duplicate service"); }
        }
        List<Signal> signals = new ArrayList<>();
        if (forecast.status != ForecastSnapshot.Status.AVAILABLE) {
            return uncertain(forecast, decisionMs, signals, ConnectionStatus.FORECAST_UNAVAILABLE);
        }
        Prediction prediction = forecast.prediction.orElseThrow();
        Point observed = prediction.observedPosition.orElseThrow();
        Point target = prediction.predictedPosition.orElseThrow();
        boolean stale = false, unknown = false, boundary = false;
        List<ServiceId> covered = new ArrayList<>(), ready = new ArrayList<>();
        for (Service service : services) {
            NodeStateSnapshot node = service.node;
            if (!service.application.acceptsDeviceData) {
                signals.add(new Signal(service.id, Geometry.NOT_APPLICABLE, OptionalDouble.empty(), OptionalDouble.empty()));
                continue;
            }
            if (node.observedAtMs != decisionMs) {
                stale = true;
                signals.add(new Signal(service.id, Geometry.UNCERTAIN, OptionalDouble.empty(), OptionalDouble.empty()));
                continue;
            }
            if (node.position.isEmpty() || node.deviceCoverage.kind == NodeStateSnapshot.CoverageKind.UNKNOWN
                    || node.deviceCoverage.kind == NodeStateSnapshot.CoverageKind.NOT_APPLICABLE) {
                unknown = true;
                signals.add(new Signal(service.id, Geometry.UNCERTAIN, OptionalDouble.empty(), OptionalDouble.empty()));
                continue;
            }
            NodeStateSnapshot.Position center = node.position.orElseThrow();
            double before = distance(observed, center), after = distance(target, center);
            boolean unbounded = node.deviceCoverage.kind == NodeStateSnapshot.CoverageKind.UNBOUNDED;
            double radius = unbounded ? Double.POSITIVE_INFINITY : node.deviceCoverage.radiusMeters.orElseThrow();
            boolean insideBefore = before <= radius, insideAfter = after <= radius;
            boolean nearBefore = !unbounded && Math.abs(radius - before) <= boundaryMarginMeters;
            boolean nearAfter = !unbounded && Math.abs(radius - after) <= boundaryMarginMeters;
            Geometry geometry = nearBefore || nearAfter ? Geometry.UNCERTAIN
                    : insideBefore ? insideAfter ? Geometry.STAY : Geometry.LEAVE
                    : insideAfter ? Geometry.ENTER : Geometry.OUTSIDE;
            signals.add(new Signal(service.id, geometry, OptionalDouble.of(after),
                    unbounded ? OptionalDouble.empty() : OptionalDouble.of(radius - after)));
            boundary |= nearAfter;
            if (insideAfter) {
                covered.add(service.id);
                if (node.broker.isPresent() && node.broker.orElseThrow().ready) { ready.add(service.id); }
            }
        }
        if (stale) { return uncertain(forecast, decisionMs, signals, ConnectionStatus.STALE_NODE_STATE); }
        if (unknown) { return uncertain(forecast, decisionMs, signals, ConnectionStatus.UNKNOWN_COVERAGE); }
        if (boundary) { return uncertain(forecast, decisionMs, signals, ConnectionStatus.BOUNDARY); }
        if (current.isEmpty() || !current.get().runId.equals(runId) || !current.get().deviceId.equals(deviceId)
                || current.get().observedAtMs < prediction.originMs || current.get().observedAtMs > decisionMs
                || current.get().service.filter(id -> !ids.contains(id)).isPresent()) {
            return uncertain(forecast, decisionMs, signals, ConnectionStatus.UNKNOWN_CONNECTION);
        }
        Optional<ServiceId> previous = current.orElseThrow().service;
        if (ready.isEmpty() && !covered.isEmpty()) {
            // Native StableConnection may wake a service. Readiness at the target is unknown;
            // this adapter must not execute that wake-up or report a definite arrival.
            return uncertain(forecast, decisionMs, signals, ConnectionStatus.SERVICE_NOT_READY);
        }
        Optional<ServiceId> chosen = previous.filter(ready::contains);
        if (chosen.isEmpty() && !ready.isEmpty()) { chosen = Optional.of(ready.get(0)); }
        Change change = chosen.equals(previous) ? chosen.isPresent() ? Change.STAY : Change.NONE
                : chosen.isEmpty() ? Change.DISCONNECT : previous.isEmpty() ? Change.CONNECT : Change.SWITCH;
        return new Result(forecast, decisionMs, signals, chosen.isPresent()
                ? ConnectionStatus.ESTIMATED : ConnectionStatus.NONE_COVERED, chosen, change);
    }

    private static Result uncertain(ForecastSnapshot forecast, long decisionMs, List<Signal> signals,
            ConnectionStatus reason) {
        return new Result(forecast, decisionMs, signals, reason, Optional.empty(), Change.UNKNOWN);
    }

    private static double distance(Point point, NodeStateSnapshot.Position center) {
        double dlat = Math.toRadians(center.latitudeDegrees - point.latitudeDegrees);
        double dlon = Math.toRadians(center.longitudeDegrees - point.longitudeDegrees);
        double a = Math.sin(dlat / 2) * Math.sin(dlat / 2)
                + Math.cos(Math.toRadians(point.latitudeDegrees)) * Math.cos(Math.toRadians(center.latitudeDegrees))
                * Math.sin(dlon / 2) * Math.sin(dlon / 2);
        a = Math.max(0, Math.min(1, a));
        return 6378137.0 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }
}
