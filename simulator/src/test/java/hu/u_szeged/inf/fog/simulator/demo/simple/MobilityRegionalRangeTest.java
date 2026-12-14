package hu.u_szeged.inf.fog.simulator.demo.simple;

import hu.u_szeged.inf.fog.simulator.iot.mobility.RandomWalkMobilityStrategy;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import static org.junit.jupiter.api.Assertions.*;

/** Regional radius is an origin bound, independent of fog access coverage. */
class MobilityRegionalRangeTest {
    @TempDir Path directory;
    private static final String CITIES = "infrastructure=hungary-cities\ncity_placement=Sopron_fog2\n"
            + "city_coverage_km=20\nmobility_strategy=random_walk\n";

    private MobilityScenarioConfig read(String text) throws Exception {
        Path file = directory.resolve("input.properties");
        Files.writeString(file, text);
        return MobilityScenarioConfig.load(file);
    }

    @Test void regionalRadiusReachesOfficialStrategyInMetres() throws Exception {
        for (double radius : new double[] {800, 100000, 500000}) {
            MobilityScenarioConfig config = read(CITIES + "radius_m=" + radius + "\n");
            RandomWalkMobilityStrategy strategy = (RandomWalkMobilityStrategy) config.movement(600000);
            assertEquals(radius, strategy.radius);
            assertEquals(2, config.speedMetersPerSecond());
        }
    }

    @Test void defaultRemainsLocalAndSavedRegionalScenarioRoundTrips() throws Exception {
        assertEquals(800, ((RandomWalkMobilityStrategy) read(CITIES).movement(600000)).radius);
        MobilityScenarioConfig config = read(CITIES + "radius_m=100000\nseed=93\n");
        config.save(directory);
        MobilityScenarioConfig restored = MobilityScenarioConfig.load(directory.resolve("scenario-effective.properties"));
        assertEquals(100000, ((RandomWalkMobilityStrategy) restored.movement(600000)).radius);
        assertEquals(93, restored.seed());
        assertTrue(Files.readString(directory.resolve("scenario-effective.properties")).contains("city_coverage_km=20"));
    }

    @Test void rejectsInvalidRegionalRadii() {
        for (String radius : new String[] {"500001", "0", "NaN", "Infinity", "-1", "true"}) {
            assertThrows(IllegalArgumentException.class, () -> read(CITIES + "radius_m=" + radius), radius);
        }
    }

    @Test void retainsStepFeasibilityGuard() throws Exception {
        assertThrows(IllegalArgumentException.class, () -> read(CITIES + "radius_m=360"));
        assertEquals(361, ((RandomWalkMobilityStrategy) read(CITIES + "radius_m=361").movement(600000)).radius);
    }

    @Test void twoNodeRadiusBoundIsUnchanged() throws Exception {
        String local = "mobility_strategy=random_walk\nradius_m=";
        assertEquals(10000, ((RandomWalkMobilityStrategy) read(local + "10000").movement(600000)).radius);
        assertThrows(IllegalArgumentException.class, () -> read(local + "10001"));
    }

    @Test void localCoordinateLimitsAreNotRelaxedByRegionalSupport() {
        String local = "infrastructure=hungary-cities\ncity_placement=Sopron_fog2\n"
                + "mobility_strategy=nomadic\nwaypoints_m=0,0;10001,0\n";
        assertThrows(IllegalArgumentException.class, () -> read(local));
    }
}
