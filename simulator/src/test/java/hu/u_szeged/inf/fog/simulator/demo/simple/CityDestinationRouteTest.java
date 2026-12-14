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

class CityDestinationRouteTest {
    @TempDir Path directory;
    private MobilityScenarioConfig read(String route, boolean repeat) throws Exception {
        Path file=directory.resolve("input.properties");
        Files.writeString(file,"infrastructure=hungary-cities\ncity_placement=Sopron_fog2\n"
                +"mobility_strategy=nomadic\nspeed_m_s=15\nroute_repeats="+repeat+"\nroute_cities="+route+"\n");
        return MobilityScenarioConfig.load(file);
    }
    @Test void followsChosenCitiesForEveryDeviceAndStopsAtDestination() throws Exception {
        MobilityScenarioConfig config=read("Sopron_fog2;Gyor_fog1;Kecskemet_fog1",false);
        NomadicMobilityStrategy m=(NomadicMobilityStrategy)config.movementForDevice(7200000,14);
        assertEquals(0.015,m.speed);assertEquals(2,m.destinations.size());
        GeoLocation[] points=m.destinations.toArray(new GeoLocation[0]);
        assertEquals(0,points[0].calculateDistance(CityTopology.deviceOrigin("Gyor_fog1",0).location()),1e-6);
        assertEquals(0,points[1].calculateDistance(CityTopology.deviceOrigin("Kecskemet_fog1",0).location()),1e-6);
        assertEquals(0,m.currentPosition.calculateDistance(CityTopology.deviceOrigin("Sopron_fog2",0).location()),1e-6);
        // Official strategy stays at the final destination after the route ends.
        Device clock=new Device(){ @Override public void tick(long fires) { } };clock.freq=60000;
        for(int i=0;i<1000;i++)m.move(clock);
        assertEquals(0,m.currentPosition.calculateDistance(points[1]),1e-5);
        assertEquals("city-destinations",config.deviceMovementProfile(14));
    }
    @Test void returnOnceAndRepeatHaveDifferentSemantics() throws Exception {
        String route="Sopron_fog2;Szombathely_fog2;Sopron_fog2";
        MobilityScenarioConfig once=read(route,false);
        assertEquals(2,((NomadicMobilityStrategy)once.movementForDevice(7200000,0)).destinations.size());
        MobilityScenarioConfig loop=read(route,true);
        assertTrue(((NomadicMobilityStrategy)loop.movementForDevice(7200000,0)).destinations.size()>2);
    }
    @Test void savesAndRestoresCityNamesAndCoordinates() throws Exception {
        MobilityScenarioConfig config=read("Sopron_fog2;Gyor_fog1;Sopron_fog2",true);
        config.save(directory);String csv=Files.readString(directory.resolve("route_waypoints.csv"));
        MobilityScenarioConfig restored=MobilityScenarioConfig.load(directory.resolve("scenario-effective.properties"));
        restored.save(directory);assertEquals(csv,Files.readString(directory.resolve("route_waypoints.csv")));
        assertTrue(restored.metadata().contains("route_cities=Sopron_fog2;Gyor_fog1;Sopron_fog2"));
        assertTrue(restored.widthMeters()>50000);
        NomadicMobilityStrategy a=(NomadicMobilityStrategy)config.movementForDevice(7200000,0);
        NomadicMobilityStrategy b=(NomadicMobilityStrategy)config.movementForDevice(7200000,1);
        double lat=b.destinations.peek().latitude;a.destinations.peek().latitude=-80;
        assertEquals(lat,b.destinations.peek().latitude);
    }
    @Test void rejectsInvalidCityLists() {
        for(String route:new String[]{"Sopron_fog2;Sopron_fog2","Gyor_fog1;Sopron_fog2","Sopron_fog2;Budapest_cloud","Sopron_fog2;distributed","Sopron_fog2;", "Sopron_fog2"}){
            assertThrows(IllegalArgumentException.class,()->read(route,false),route);
        }
        assertThrows(IllegalArgumentException.class,()->read("Sopron_fog2;Gyor_fog1",true));
    }
}
