package hu.u_szeged.inf.fog.simulator.demo.simple;

import hu.u_szeged.inf.fog.simulator.demo.CityTopology;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.iot.mobility.NomadicMobilityStrategy;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import static org.junit.jupiter.api.Assertions.*;

/** Movement geometry only. Full connection, upload and model audits run in the staged pilot. */
class MobilityCityTripTest {
    @TempDir Path directory;
    private static final String BASE = "mobility_strategy=nomadic\ninfrastructure=hungary-cities\n"
            + "city_placement=distributed\ncity_coverage_km=30\nspeed_m_s=4.1\n"
            + "duration_minutes=120\ndrain_minutes=1440\nroute_repeats=true\n"
            + "waypoints_m=0,0;1600,0;1600,600;0,0\n";
    private static final String TRIP = "city_trip=sopron-szombathely-return\ncity_trip_speed_m_s=15\n";

    private MobilityScenarioConfig read(String text) throws Exception {
        Path path = directory.resolve("scenario.properties");
        Files.writeString(path, text);
        return MobilityScenarioConfig.load(path);
    }

    private GeoLocation step(NomadicMobilityStrategy movement, double meters) throws Exception {
        Method method = NomadicMobilityStrategy.class.getDeclaredMethod("setPosition", double.class);
        method.setAccessible(true);
        return (GeoLocation) method.invoke(movement, meters);
    }

    @Test void onlyTheTwoSopronDevicesTravelAndTheyReturnWithinThePilot() throws Exception {
        MobilityScenarioConfig config = read(BASE + TRIP);
        GeoLocation a = CityTopology.deviceOrigin("Sopron_fog2", 0).location();
        GeoLocation b = CityTopology.deviceOrigin("Szombathely_fog2", 0).location();
        assertTrue(a.calculateDistance(b) > 55000 && a.calculateDistance(b) < 57000);
        List<Integer> travellers = new ArrayList<>();
        for (int device = 0; device < 15; device++) {
            NomadicMobilityStrategy movement = (NomadicMobilityStrategy) config.movementForDevice(config.simulationLimitMillis(), device);
            if (config.isCityTripDevice(device)) {
                travellers.add(device);
                assertEquals(.015, movement.speed);
                int connected = 0, changes = 0;
                for (int minute = 0; minute < 120; minute++) {
                    GeoLocation at = step(movement, 900);
                    double da = at.calculateDistance(a), db = at.calculateDistance(b);
                    assertTrue(Math.min(da, db) <= 30000, "Corridor must be geometrically covered");
                    if ((connected == 0 ? da : db) > 30000) { connected = 1 - connected; changes++; }
                }
                assertEquals(2, changes);
                assertEquals(0, connected);
            } else {
                assertEquals(.0041, movement.speed);
                for (int minute = 0; minute < 120; minute++) {
                    assertTrue(step(movement, 246).calculateDistance(config.deviceStart(device)) < 1800);
                }
            }
        }
        assertEquals(List.of(0, 9), travellers);
    }

    @Test void saveAndReloadRetainBothLocalAndIntercityRoutes() throws Exception {
        MobilityScenarioConfig config = read(BASE + TRIP);
        config.save(directory);
        assertEquals(4, Files.readAllLines(directory.resolve("city_trip_waypoints.csv")).size());
        MobilityScenarioConfig restored = MobilityScenarioConfig.load(directory.resolve("scenario-effective.properties"));
        assertTrue(restored.isCityTripDevice(9));
        assertFalse(restored.isCityTripDevice(1));
        assertEquals(15, restored.deviceSpeedMetersPerSecond(0));
        assertEquals(config.metadata(), restored.metadata());
        NomadicMobilityStrategy first = (NomadicMobilityStrategy) restored.movementForDevice(restored.simulationLimitMillis(), 0);
        NomadicMobilityStrategy second = (NomadicMobilityStrategy) restored.movementForDevice(restored.simulationLimitMillis(), 9);
        GeoLocation[] points = first.destinations.toArray(new GeoLocation[0]);
        assertNotSame(points[0], points[2]);
        points[0].latitude = -80;
        assertEquals(47.2, points[2].latitude);
        assertEquals(47.2, second.destinations.peek().latitude);
    }

    @Test void oldScenariosStayLocalAndUnsupportedCombinationsAreRejected() throws Exception {
        MobilityScenarioConfig local = read(BASE);
        assertFalse(local.hasCityTrip());
        assertEquals("local", local.deviceMovementProfile(0));
        assertTrue(((NomadicMobilityStrategy) local.movementForDevice(local.simulationLimitMillis(), 0))
                .destinations.peek().calculateDistance(local.deviceStart(0)) < 1800);
        for (String invalid : new String[] {
                BASE + "city_trip=unknown", BASE + "city_trip_speed_m_s=15",
                BASE.replace("distributed", "Sopron_fog2") + TRIP,
                BASE + TRIP.replace("=15", "=NaN"), BASE + TRIP.replace("=15", "=51"),
                BASE.replace("1600,0", "10001,0") + TRIP}) {
            assertThrows(IllegalArgumentException.class, () -> read(invalid));
        }
        assertThrows(IllegalArgumentException.class, () -> read("mobility_strategy=random_walk\n"
                + "infrastructure=hungary-cities\n" + TRIP));
        assertThrows(IllegalArgumentException.class, () -> read("mobility_strategy=nomadic\n"
                + "waypoints_m=0,0;100,0\n" + TRIP));
    }
}
