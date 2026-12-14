package hu.u_szeged.inf.fog.simulator.demo.simple;

import hu.u_szeged.inf.fog.simulator.demo.CityTopology;
import hu.u_szeged.inf.fog.simulator.iot.Device;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.iot.mobility.NomadicMobilityStrategy;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import static org.junit.jupiter.api.Assertions.*;

class GeographicRouteTest {
    @TempDir Path directory;
    private static final String BASE="infrastructure=hungary-cities\ncity_placement=custom\n"
            +"mobility_strategy=nomadic\nstart_latitude_deg=47.68\nstart_longitude_deg=16.65\n"
            +"speed_m_s=15\nroute_repeats=false\nroute_latlon=47.68,16.65;47.25,16.7;47.58,17.55\n";
    private MobilityScenarioConfig read(String text) throws Exception {
        Path file=directory.resolve("input.properties");Files.writeString(file,text);return MobilityScenarioConfig.load(file);
    }
    @Test void preservesOffCentreOriginForEveryDevice() throws Exception {
        MobilityScenarioConfig c=read(BASE);
        assertTrue(c.hasGeographicRoute());assertEquals("custom",c.cityPlacement());
        for(int i:new int[]{0,8,99}) {
            assertEquals(47.68,c.deviceStart(i).latitude);assertEquals(16.65,c.deviceStart(i).longitude);
            assertEquals("geographic-route",c.deviceMovementProfile(i));assertFalse(c.isCityTripDevice(i));
            assertTrue(c.deviceStart(i).calculateDistance(CityTopology.deviceOrigin("Sopron_fog2",0).location())>1000);
        }
    }
    @Test void officialMovementVisitsActualCoordinatesAndStops() throws Exception {
        MobilityScenarioConfig c=read(BASE);
        NomadicMobilityStrategy m=(NomadicMobilityStrategy)c.movementForDevice(7200000,8);
        assertEquals(.015,m.speed);assertEquals(47.68,m.currentPosition.latitude);
        GeoLocation[] points=m.destinations.toArray(new GeoLocation[0]);
        assertEquals(2,points.length);assertEquals(47.25,points[0].latitude);assertEquals(16.7,points[0].longitude);
        assertEquals(47.58,points[1].latitude);assertEquals(17.55,points[1].longitude);
        Device clock=new Device(){@Override public void tick(long fires){}};clock.freq=60000;
        for(int i=0;i<1000;i++)m.move(clock);
        assertEquals(0,m.currentPosition.calculateDistance(new GeoLocation(47.58,17.55)),1e-5);
    }
    @Test void rejectsAnImplicitCityCentreOrigin() throws Exception {
        MobilityScenarioConfig c=read(BASE);
        assertThrows(IllegalArgumentException.class,()->c.movement(7200000,CityTopology.deviceOrigin("Sopron_fog2",0).location()));
    }
    @Test void savedScenarioAndRouteRoundTripExactly() throws Exception {
        MobilityScenarioConfig c=read(BASE);c.save(directory);
        String csv=Files.readString(directory.resolve("route_waypoints.csv"));
        assertTrue(csv.startsWith("waypoint_index,latitude_deg,longitude_deg\n0,47.68,16.65\n"));
        MobilityScenarioConfig restored=MobilityScenarioConfig.load(directory.resolve("scenario-effective.properties"));
        restored.save(directory);assertEquals(csv,Files.readString(directory.resolve("route_waypoints.csv")));
        assertEquals(c.metadata(),restored.metadata());assertEquals("custom",restored.cityPlacement());
        assertTrue(c.widthMeters()>50000);assertTrue(c.heightMeters()>40000);
    }
    @Test void separateDevicesOwnSeparateMutablePositions() throws Exception {
        MobilityScenarioConfig c=read(BASE);
        NomadicMobilityStrategy a=(NomadicMobilityStrategy)c.movementForDevice(7200000,0);
        NomadicMobilityStrategy b=(NomadicMobilityStrategy)c.movementForDevice(7200000,1);
        a.currentPosition.latitude=48;a.destinations.peek().latitude=49;
        assertEquals(47.68,b.currentPosition.latitude);assertEquals(47.25,b.destinations.peek().latitude);
        assertEquals(47.68,c.deviceStart(0).latitude);
    }
    @Test void returnOnceAndRepeatedRouteHaveDistinctExecution() throws Exception {
        String closed=BASE.replace("47.58,17.55\n","47.58,17.55;47.68,16.65\n");
        MobilityScenarioConfig once=read(closed);
        assertEquals(3,((NomadicMobilityStrategy)once.movementForDevice(7200000,0)).destinations.size());
        MobilityScenarioConfig repeat=read(closed.replace("route_repeats=false","route_repeats=true"));
        assertTrue(((NomadicMobilityStrategy)repeat.movementForDevice(7200000,0)).destinations.size()>3);
        assertThrows(IllegalArgumentException.class,()->read(BASE.replace("route_repeats=false","route_repeats=true")));
    }
    @Test void allowsPositionsOutsideCoverageAndAtRegionBounds() throws Exception {
        String text=BASE.replace("start_latitude_deg=47.68","start_latitude_deg=45")
                .replace("start_longitude_deg=16.65","start_longitude_deg=15")
                .replace("route_latlon=47.68,16.65;47.25,16.7;47.58,17.55","route_latlon=45,15;49.5,23");
        assertEquals(45,read(text).deviceStart(99).latitude);
    }
    @Test void rejectsMixedModesAndMismatchedStart() {
        for(String text:new String[]{BASE+"waypoints_m=0,0;1000,0\n",BASE+"route_cities=Sopron_fog2;Gyor_fog1\n",
                BASE.replace("city_placement=custom","city_placement=Sopron_fog2"),
                BASE.replace("mobility_strategy=nomadic","mobility_strategy=random_walk"),
                BASE.replace("infrastructure=hungary-cities","infrastructure=two-node"),
                BASE.replace("start_latitude_deg=47.68","start_latitude_deg=47.7"),
                BASE.replace("route_latlon=47.68,16.65;47.25,16.7;47.58,17.55\n",""),
                BASE+"city_trip=sopron-szombathely-return\n"}) {
            assertThrows(IllegalArgumentException.class,()->read(text));
        }
    }
    @Test void rejectsInvalidPointsAndInsufficientDistance() {
        for(String route:new String[]{"47.68,16.65", "47.68,16.65;", "47.68,16.65;47.68,16.65",
                "47.68,16.65;47.6801,16.65", "47.68,16.65;NaN,16", "47.68,16.65;47,Infinity",
                "47.68,16.65;44.9,16", "47.68,16.65;49.6,16", "47.68,16.65;47,14.9", "47.68,16.65;47,23.1"}) {
            assertThrows(IllegalArgumentException.class,()->read(BASE.replace("47.68,16.65;47.25,16.7;47.58,17.55",route)),route);
        }
    }
    @Test void enforcesRoutePointLimit() throws Exception {
        String route=String.join(";",java.util.Collections.nCopies(50,"47.68,16.65;47.25,16.7"));
        assertEquals(99,((NomadicMobilityStrategy)read(BASE.replace("47.68,16.65;47.25,16.7;47.58,17.55",route))
                .movementForDevice(7200000,0)).destinations.size());
        assertThrows(IllegalArgumentException.class,()->read(BASE.replace("47.68,16.65;47.25,16.7;47.58,17.55",route+";47.68,16.65")));
    }
}
