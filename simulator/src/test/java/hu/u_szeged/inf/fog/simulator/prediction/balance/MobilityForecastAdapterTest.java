package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static org.junit.jupiter.api.Assertions.*;
import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot.Point;
import hu.u_szeged.inf.fog.simulator.prediction.balance.MobilityForecastAdapter.*;
import hu.u_szeged.inf.fog.simulator.prediction.balance.NodeStateSnapshot.*;
import java.util.List;
import java.util.Optional;
import java.util.OptionalDouble;
import java.util.OptionalInt;
import java.util.OptionalLong;
import org.junit.jupiter.api.Test;

class MobilityForecastAdapterTest {
    static final long NOW = 60000;

    Service service(String node, double longitude, long radius, boolean ready, boolean accepts) {
        return service(node, longitude, radius, ready, accepts, NOW);
    }

    Service service(String node, double longitude, long radius, boolean ready, boolean accepts, long time) {
        ApplicationState app = new ApplicationState(node + "-app", accepts, Optional.empty(),
                700, 0, 0, 5, 800, 0, List.of(), new TaskSpec(100, 1, .01), 60000, OptionalLong.empty());
        Coverage coverage = new Coverage(!accepts ? CoverageKind.NOT_APPLICABLE
                : radius < 0 ? CoverageKind.UNBOUNDED : CoverageKind.FINITE,
                radius < 0 || !accepts ? OptionalLong.empty() : OptionalLong.of(radius));
        ComputeInstanceState broker = new ComputeInstanceState(0, ready ? "RUNNING" : "SHUTDOWN", false,
                ready, Optional.empty(), OptionalInt.empty(), Optional.empty());
        NodeStateSnapshot snapshot = new NodeStateSnapshot(node, time, Optional.of(new Position(0, longitude)),
                coverage, List.of(), List.of(app), Optional.of(broker));
        return new Service(snapshot, app.applicationId);
    }

    ForecastSnapshot forecast(double before, double after) {
        return ForecastSnapshot.position("run", "2", "LSTM", "v0001", "lstm", NOW, NOW + 60000,
                new Point(0, before), new Point(0, after));
    }

    Optional<ConnectionObservation> current(ServiceId id) {
        return Optional.of(new ConnectionObservation("run", "2", NOW, Optional.ofNullable(id)));
    }

    Result read(ForecastSnapshot input, Optional<ConnectionObservation> current, List<Service> services) {
        return MobilityForecastAdapter.read(input, "run", "2", NOW, 60000, current, services, 1);
    }

    @Test void enteringAndLeavingCoverageProducesOneConnectionEstimateAndNoQueueArithmetic() {
        Service west = service("west", 0, 2000, true, true), east = service("east", .1, 2000, true, true);
        Result result = read(forecast(0, .1), current(west.id), List.of(west, east));
        assertEquals(Geometry.LEAVE, result.coverage.get(0).geometry);
        assertEquals(Geometry.ENTER, result.coverage.get(1).geometry);
        assertEquals(east.id, result.estimatedConnection.orElseThrow());
        assertEquals(Change.SWITCH, result.change);
        assertTrue(result.forecast.prediction.orElseThrow().queuedBytes.isEmpty());
        assertEquals(700, west.node.queuedBytes);
        assertEquals(700, east.node.queuedBytes);
    }

    @Test void overlapKeepsTheCurrentReadyServiceRatherThanChoosingTheNearest() {
        Service west = service("west", 0, 20000, true, true), east = service("east", .1, 20000, true, true);
        Result result = read(forecast(.1, 0), current(east.id), List.of(west, east));
        assertEquals(Geometry.STAY, result.coverage.get(0).geometry);
        assertEquals(Geometry.STAY, result.coverage.get(1).geometry);
        assertEquals(east.id, result.estimatedConnection.orElseThrow());
        assertEquals(Change.STAY, result.change);
    }

    @Test void disconnectedDeviceUsesNativeServiceOrderAndDoesNotCountBothOverlappingNodes() {
        Service west = service("west", 0, 20000, true, true), east = service("east", .1, 20000, true, true);
        Result result = read(forecast(.5, .05), current(null), List.of(east, west));
        assertEquals(east.id, result.estimatedConnection.orElseThrow());
        assertEquals(Change.CONNECT, result.change);
        assertEquals(2, result.coverage.stream().filter(s -> s.geometry == Geometry.ENTER).count());
        assertEquals(west.id, read(forecast(.5, .05), current(null), List.of(west, east)).estimatedConnection.orElseThrow());
    }

    @Test void readyServiceIsPreferredWithoutWakingAnUnreadyOne() {
        Service asleep = service("asleep", 0, 2000, false, true), ready = service("ready", 0, 2000, true, true);
        Result result = read(forecast(0, 0), current(asleep.id), List.of(asleep, ready));
        assertEquals(ready.id, result.estimatedConnection.orElseThrow());
        assertFalse(asleep.node.broker.orElseThrow().ready);
        Result waiting = read(forecast(.1, 0), current(null), List.of(asleep));
        assertEquals(ConnectionStatus.SERVICE_NOT_READY, waiting.connectionStatus);
        assertEquals(Geometry.ENTER, waiting.coverage.get(0).geometry);
        assertTrue(waiting.estimatedConnection.isEmpty());
    }

    @Test void cloudWithoutDirectDeviceServiceIsNotAnArrivalCandidate() {
        Service cloud = service("Budapest", 0, -1, true, false);
        Result result = read(forecast(0, 0), current(null), List.of(cloud));
        assertEquals(Geometry.NOT_APPLICABLE, result.coverage.get(0).geometry);
        assertEquals(ConnectionStatus.NONE_COVERED, result.connectionStatus);
        assertEquals(Change.NONE, result.change);
    }

    @Test void boundaryPointIsUncertainRatherThanADefiniteArrival() {
        Service node = service("west", 0, 1000, true, true);
        double longitude = Math.toDegrees(1000.0 / 6378137.0);
        Result result = read(forecast(.1, longitude), current(null), List.of(node));
        assertEquals(ConnectionStatus.BOUNDARY, result.connectionStatus);
        assertEquals(Geometry.UNCERTAIN, result.coverage.get(0).geometry);
        assertEquals(1000, result.coverage.get(0).distanceAtTargetMeters.orElseThrow(), 1e-8);
        assertTrue(result.estimatedConnection.isEmpty());
    }

    @Test void unboundedCoverageAndDatelineUseMetresWithoutInventedBoundaries() {
        Service unlimited = service("unlimited", 0, -1, true, true);
        Result unbounded = read(forecast(0, 150), current(unlimited.id), List.of(unlimited));
        assertEquals(Geometry.STAY, unbounded.coverage.get(0).geometry);
        assertTrue(unbounded.coverage.get(0).boundaryClearanceMeters.isEmpty());
        Service dateline = service("dateline", 179.999, 300, true, true);
        Result wrapped = read(forecast(179, -179.999), current(null), List.of(dateline));
        assertEquals(Geometry.ENTER, wrapped.coverage.get(0).geometry);
        assertEquals(222.63898, wrapped.coverage.get(0).distanceAtTargetMeters.orElseThrow(), .00001);
    }

    @Test void staleOrFutureNodeAndConnectionStatesAreNotPretendedCurrent() {
        for (long time : new long[] {NOW - 1, NOW + 1}) {
            Service node = service("west", 0, 2000, true, true, time);
            assertEquals(ConnectionStatus.STALE_NODE_STATE, read(forecast(0, 0), current(null), List.of(node)).connectionStatus);
            ConnectionObservation connection = new ConnectionObservation("run", "2", time, Optional.empty());
            assertEquals(ConnectionStatus.UNKNOWN_CONNECTION,
                    read(forecast(0, 0), Optional.of(connection), List.of(service("west", 0, 2000, true, true))).connectionStatus);
        }
        assertEquals(ConnectionStatus.UNKNOWN_CONNECTION, read(forecast(0, 0), Optional.empty(), List.of()).connectionStatus);
        assertEquals(ConnectionStatus.UNKNOWN_CONNECTION, read(forecast(0, 0), current(new ServiceId("missing", "app")), List.of()).connectionStatus);
    }

    @Test void missingForecastIsDistinctFromValidNoCoverage() {
        ForecastSnapshot missing = ForecastSnapshot.unavailable(ForecastSnapshot.Kind.POSITION, "run", "2",
                ForecastSnapshot.Status.SAMPLING_ENDED, OptionalLong.of(NOW));
        Result unavailable = read(missing, current(null), List.of());
        assertEquals(ConnectionStatus.FORECAST_UNAVAILABLE, unavailable.connectionStatus);
        assertEquals(Change.UNKNOWN, unavailable.change);
        assertEquals(ConnectionStatus.NONE_COVERED, read(forecast(0, .5), current(null), List.of()).connectionStatus);
        Service node = service("west", 0, 1000, true, true);
        assertEquals(Change.DISCONNECT, read(forecast(0, .5), current(node.id), List.of(node)).change);
    }

    @Test void unknownCoverageIsNotZeroRadiusAndSnapshotsAreImmutable() {
        Service original = service("west", 0, 1000, true, true);
        NodeStateSnapshot unknown = new NodeStateSnapshot("west", NOW, Optional.empty(),
                new Coverage(CoverageKind.UNKNOWN, OptionalLong.empty()), List.of(), original.node.applications, original.node.broker);
        Result result = read(forecast(0, 0), current(null), List.of(new Service(unknown, "west-app")));
        assertEquals(ConnectionStatus.UNKNOWN_COVERAGE, result.connectionStatus);
        assertTrue(result.coverage.get(0).distanceAtTargetMeters.isEmpty());
        assertThrows(UnsupportedOperationException.class, () -> result.coverage.clear());
    }

    @Test void repeatedReadsDoNotAdvanceTheSimulatorOrCreateResourceActions() {
        Service node = service("west", 0, 1000, true, true);
        long now = Timed.getFireCount(), next = Timed.getNextFire();
        ForecastSnapshot input = forecast(0, 0);
        for (int i = 0; i < 10; i++) {
            assertEquals(node.id, read(input, current(node.id), List.of(node)).estimatedConnection.orElseThrow());
        }
        assertEquals(now, Timed.getFireCount());
        assertEquals(next, Timed.getNextFire());
        assertEquals(700, node.node.queuedBytes);
        assertEquals(5, node.node.completedTasks);
    }

    @Test void duplicateServicesAndInvalidMarginAreRejected() {
        Service node = service("west", 0, 1000, true, true);
        assertThrows(IllegalArgumentException.class, () -> read(forecast(0, 0), current(null), List.of(node, node)));
        assertThrows(IllegalArgumentException.class, () -> MobilityForecastAdapter.read(forecast(0, 0), "run", "2", NOW,
                60000, current(null), List.of(node), Double.NaN));
    }
}
