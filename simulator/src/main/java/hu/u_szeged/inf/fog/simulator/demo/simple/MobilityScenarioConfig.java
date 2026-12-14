package hu.u_szeged.inf.fog.simulator.demo.simple;

import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.demo.CityTopology;
import hu.u_szeged.inf.fog.simulator.iot.mobility.MobilityStrategy;
import hu.u_szeged.inf.fog.simulator.iot.mobility.NomadicMobilityStrategy;
import hu.u_szeged.inf.fog.simulator.iot.mobility.RandomWalkMobilityStrategy;
import hu.u_szeged.inf.fog.simulator.iot.mobility.RandomCityMotion;
import hu.u_szeged.inf.fog.simulator.iot.mobility.RandomCityMobilityStrategy;
import java.io.IOException;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;
import java.util.Set;

/** Selects official movement and explicit infrastructure profiles on a fixed sampling interval. */
public final class MobilityScenarioConfig {
    private static final String DEFAULT_POINTS = "0,0;1600,0;1600,1200;0,1200;0,0";
    private static final Set<String> KEYS = Set.of("scenario_name", "seed", "mobility_strategy",
            "start_latitude_deg", "start_longitude_deg", "speed_m_s", "waypoints_m", "route_repeats",
            "speed_min_m_s", "speed_max_m_s", "radius_m", "duration_minutes", "drain_minutes",
            "infrastructure", "city_placement", "city_coverage_km", "device_workload",
            "city_trip", "city_trip_speed_m_s", "broker_policy", "route_cities", "route_latlon", "movement_style");
    private static final String RETURN_TRIP = "sopron-szombathely-return";
    private final DeviceWorkloadProfile deviceWorkload;
    private final String infrastructure;
    private final String brokerPolicy;
    private final String cityPlacement;
    private final boolean geographicRoute;
    private final long cityCoverageKm;
    private final String cityTrip;
    private final double cityTripSpeed;
    private final String name;
    private final long seed;
    private final int durationMinutes;
    private final int drainMinutes;
    private final String strategy;
    private final RandomCityMotion.Style movementStyle;
    private final boolean legacy;
    private final boolean repeats;
    private final double latitude;
    private final double longitude;
    private final double speed;
    private final double maximumSpeed;
    private final double radius;
    private final List<String> routeCities = new ArrayList<>();
    private final List<double[]> offsets = new ArrayList<>();
    private final List<GeoLocation> points = new ArrayList<>();
    private final double length;

    private MobilityScenarioConfig(Properties properties) {
        for (String key : properties.stringPropertyNames()) {
            if (!KEYS.contains(key)) { throw new IllegalArgumentException("Unknown scenario key: " + key); }
        }
        deviceWorkload = DeviceWorkloadProfile.parse(properties.getProperty("device_workload", "constant").trim());
        brokerPolicy = properties.getProperty("broker_policy", "reactive").trim();
        if (!brokerPolicy.equals("reactive") && !brokerPolicy.equals("cv-prewarm")) {
            throw new IllegalArgumentException("broker_policy must be reactive or cv-prewarm");
        }
        infrastructure = properties.getProperty("infrastructure", "two-node").trim();
        if (!infrastructure.equals("two-node") && !infrastructure.equals("hungary-cities")) {
            throw new IllegalArgumentException("Unknown infrastructure");
        }
        strategy = properties.getProperty("mobility_strategy", "nomadic").trim();
        if (!Set.of("nomadic", "random_walk", "random_city").contains(strategy)) {
            throw new IllegalArgumentException("Unknown mobility_strategy");
        }
        movementStyle = RandomCityMotion.Style.parse(properties.getProperty("movement_style", "balanced").trim());
        if (!isRandomCity()) { reject(properties, "movement_style"); }
        cityPlacement = properties.getProperty("city_placement", isRandomCity() ? "random-area" : "distributed").trim();
        if (isRandomCity() && (!isCityTopology() || !cityPlacement.equals("random-area"))) {
            throw new IllegalArgumentException("random_city requires hungary-cities and random-area placement");
        }
        geographicRoute = properties.containsKey("route_latlon");
        if (cityPlacement.equals("custom") != geographicRoute) {
            throw new IllegalArgumentException("Custom placement requires a geographic fixed route");
        }
        cityCoverageKm = Long.parseLong(properties.getProperty("city_coverage_km", "20").trim());
        if (cityCoverageKm < 1 || cityCoverageKm > 100) {
            throw new IllegalArgumentException("city_coverage_km must be an integer from 1 to 100");
        }
        if (isCityTopology()) {
            if (!geographicRoute && !isRandomCity()) { CityTopology.deviceOrigin(cityPlacement, 0); }
            if (!properties.containsKey("mobility_strategy")) {
                throw new IllegalArgumentException("City scenarios require an explicit mobility strategy");
            }
        } else { reject(properties, "city_placement", "city_coverage_km", "route_latlon"); }
        durationMinutes = Integer.parseInt(properties.getProperty("duration_minutes", "120").trim());
        if (durationMinutes < 10 || durationMinutes > 1440) {
            throw new IllegalArgumentException("duration_minutes must be an integer between 10 and 1440");
        }
        drainMinutes = Integer.parseInt(properties.getProperty("drain_minutes", "120").trim());
        if (drainMinutes < 1 || drainMinutes > 1440) {
            throw new IllegalArgumentException("drain_minutes must be an integer between 1 and 1440");
        }
        legacy = !properties.containsKey("mobility_strategy");
        if (legacy) { reject(properties, "start_latitude_deg", "start_longitude_deg", "route_repeats"); }
        cityTrip = properties.getProperty("city_trip", "local").trim();
        if (!cityTrip.equals("local") && !cityTrip.equals(RETURN_TRIP)) {
            throw new IllegalArgumentException("Unknown city_trip");
        }
        if (hasCityTrip()) {
            if (!isCityTopology() || !cityPlacement.equals("distributed") || !strategy.equals("nomadic")) {
                throw new IllegalArgumentException("City trips require hungary-cities, distributed placement and nomadic movement");
            }
            cityTripSpeed = number(properties, "city_trip_speed_m_s", 15, .1, 50);
        } else {
            reject(properties, "city_trip_speed_m_s");
            cityTripSpeed = 0;
        }
        name = properties.getProperty("scenario_name", legacy ? "rectangle-default" : "official-" + strategy).trim();
        if (!name.matches("[A-Za-z0-9_-]{1,64}")) {
            throw new IllegalArgumentException("scenario_name must contain 1-64 letters, digits, _ or -");
        }
        seed = Long.parseLong(properties.getProperty("seed", "42").trim());
        latitude = number(properties, "start_latitude_deg", 47.73, -85, 85);
        longitude = number(properties, "start_longitude_deg", 18.27, -180, 180);
        if (isRandomCity()) {
            reject(properties, "waypoints_m", "route_repeats", "speed_m_s", "route_cities", "route_latlon", "radius_m");
            repeats = false;
            speed = number(properties, "speed_min_m_s", 20, .1, 50);
            maximumSpeed = number(properties, "speed_max_m_s", 27.78, speed, 50);
            radius = 0; length = 0; return;
        }
        if (isRandomWalk()) {
            reject(properties, "waypoints_m", "route_repeats", "speed_m_s", "route_cities", "route_latlon");
            repeats = false;
            speed = number(properties, "speed_min_m_s", 2.0, 0, 50);
            maximumSpeed = number(properties, "speed_max_m_s", 6.0, speed, 50);
            // Regional walks may span cities; local two-node scenarios retain their original bound.
            radius = number(properties, "radius_m", 800, 1, isCityTopology() ? 500000 : 10000);
            // At a boundary there must still be feasible directions at the largest 60-second step.
            if (maximumSpeed * 60 >= radius) {
                throw new IllegalArgumentException("radius_m must exceed speed_max_m_s * 60 for this sampler");
            }
            length = 0;
            return;
        }
        reject(properties, "speed_min_m_s", "speed_max_m_s", "radius_m");
        String repeatText = properties.getProperty("route_repeats", Boolean.toString(legacy)).trim();
        if (!repeatText.equals("true") && !repeatText.equals("false")) {
            throw new IllegalArgumentException("route_repeats must be true or false");
        }
        repeats = Boolean.parseBoolean(repeatText);
        speed = number(properties, "speed_m_s", 4.1, 0.1, 50);
        maximumSpeed = speed;
        radius = 0;
        if (geographicRoute) {
            if (!isCityTopology() || hasCityTrip() || !cityPlacement.equals("custom")) {
                throw new IllegalArgumentException("Geographic routes require custom placement in the city topology");
            }
            reject(properties, "route_cities", "waypoints_m");
            String[] rows = properties.getProperty("route_latlon").trim().split(";", -1);
            if (rows.length < (repeats ? 3 : 2) || rows.length > 100) {
                throw new IllegalArgumentException("Provide 2-100 geographic route points including the start");
            }
            double sum = 0;
            for (String row : rows) {
                String[] pair = row.trim().split(",", -1);
                if (pair.length != 2) { throw new IllegalArgumentException("Expected latitude,longitude"); }
                double lat = Double.parseDouble(pair[0].trim()), lon = Double.parseDouble(pair[1].trim());
                if (!Double.isFinite(lat) || !Double.isFinite(lon) || lat < 45 || lat > 49.5 || lon < 15 || lon > 23) {
                    throw new IllegalArgumentException("Geographic route exceeds the simulation region: latitude 45-49.5, longitude 15-23");
                }
                GeoLocation point = new GeoLocation(lat, lon);
                if (!points.isEmpty()) {
                    double distance = points.get(points.size() - 1).calculateDistance(point);
                    if (distance < 1) { throw new IllegalArgumentException("Adjacent waypoints must be at least 1 m apart"); }
                    sum += distance;
                }
                points.add(point);
            }
            GeoLocation first = points.get(0), last = points.get(points.size() - 1);
            if (first.latitude != latitude || first.longitude != longitude) {
                throw new IllegalArgumentException("Route start differs from the configured device coordinates");
            }
            if (repeats && (last.latitude != first.latitude || last.longitude != first.longitude)) {
                throw new IllegalArgumentException("A repeated route must return to its starting coordinates");
            }
            if (sum < 100) { throw new IllegalArgumentException("Route length must be at least 100 m"); }
            length = sum;
            return;
        }
        if (properties.containsKey("route_cities")) {
            if (!isCityTopology() || hasCityTrip() || cityPlacement.equals("distributed")) {
                throw new IllegalArgumentException("City destinations require one starting fog city, without a legacy city trip");
            }
            reject(properties, "waypoints_m");
            String[] cities = properties.getProperty("route_cities").trim().split(";", -1);
            if (cities.length < (repeats ? 3 : 2) || cities.length > 100) {
                throw new IllegalArgumentException("Provide 2-100 city destinations including the start");
            }
            double sum = 0;
            for (String city : cities) {
                city = city.trim();
                if (city.equals("distributed")) { throw new IllegalArgumentException("Choose a specific fog city for every destination"); }
                GeoLocation point = CityTopology.deviceOrigin(city, 0).location();
                if (!points.isEmpty()) {
                    double distance = points.get(points.size() - 1).calculateDistance(point);
                    if (distance < 1) { throw new IllegalArgumentException("Consecutive cities must differ"); }
                    sum += distance;
                }
                points.add(point); routeCities.add(city);
            }
            if (!routeCities.get(0).equals(cityPlacement)
                    || repeats && !routeCities.get(routeCities.size() - 1).equals(cityPlacement)) {
                throw new IllegalArgumentException("City route must start at the device origin and close when repeated");
            }
            length = sum;
            return;
        }
        String route = properties.getProperty("waypoints_m", legacy ? DEFAULT_POINTS : "");
        String[] rows = route.trim().split(";", -1);
        if (rows.length < (repeats ? 3 : 2) || rows.length > 100) {
            throw new IllegalArgumentException("Provide 2-100 waypoints; a repeated route needs a closed loop");
        }
        for (String row : rows) {
            String[] values = row.trim().split(",", -1);
            if (values.length != 2) { throw new IllegalArgumentException("Expected east_m,north_m: " + row); }
            double east = Double.parseDouble(values[0].trim());
            double north = Double.parseDouble(values[1].trim());
            if (!Double.isFinite(east) || !Double.isFinite(north)
                    || Math.abs(east) > 10000 || Math.abs(north) > 10000) {
                throw new IllegalArgumentException("Waypoint offsets must be finite and within +/-10000 m");
            }
            offsets.add(new double[] {east, north});
            GeoLocation point = start();
            if (east != 0) { point = point.nextLocation(Math.abs(east), east > 0 ? 90 : 270); }
            if (north != 0) { point = point.nextLocation(Math.abs(north), north > 0 ? 0 : 180); }
            if (Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180) {
                throw new IllegalArgumentException("Waypoints exceed supported geographic coordinates");
            }
            points.add(point);
        }
        double[] first = offsets.get(0);
        double[] last = offsets.get(offsets.size() - 1);
        if (first[0] != 0 || first[1] != 0) {
            throw new IllegalArgumentException("First waypoint must be 0,0 (the configured start)");
        }
        if (repeats && (last[0] != 0 || last[1] != 0)) {
            throw new IllegalArgumentException("A repeated route must end at 0,0");
        }
        double sum = 0;
        for (int i = 1; i < points.size(); i++) {
            double distance = points.get(i - 1).calculateDistance(points.get(i));
            if (distance < 1) { throw new IllegalArgumentException("Adjacent waypoints must be at least 1 m apart"); }
            sum += distance;
        }
        if (sum < 100) { throw new IllegalArgumentException("Route length must be at least 100 m"); }
        length = sum;
    }

    private static double number(Properties properties, String key, double fallback, double min, double max) {
        double value = Double.parseDouble(properties.getProperty(key, Double.toString(fallback)).trim());
        if (!Double.isFinite(value) || value < min || value > max) {
            throw new IllegalArgumentException(key + " must be between " + min + " and " + max);
        }
        return value;
    }

    private static void reject(Properties properties, String... keys) {
        for (String key : keys) {
            if (properties.containsKey(key)) {
                throw new IllegalArgumentException("Setting does not belong to this mobility strategy: " + key);
            }
        }
    }

    /** Keeps earlier pilot and UI runs reproducible when no explicit strategy is supplied. */
    public static MobilityScenarioConfig defaults() { return new MobilityScenarioConfig(new Properties()); }

    /** Reads a UTF-8 Java properties file; unknown and incompatible keys are rejected. */
    public static MobilityScenarioConfig load(Path path) throws IOException {
        Properties properties = new Properties();
        try (Reader reader = Files.newBufferedReader(path, StandardCharsets.UTF_8)) { properties.load(reader); }
        return new MobilityScenarioConfig(properties);
    }

    public boolean hasGeographicRoute() { return geographicRoute; }
    public boolean isCityTopology() { return infrastructure.equals("hungary-cities"); }
    public String infrastructure() { return infrastructure; }
    public String brokerPolicy() { return brokerPolicy; }
    public String cityPlacement() { return cityPlacement; }
    public long cityCoverageKm() { return cityCoverageKm; }
    public boolean hasCityTrip() { return !cityTrip.equals("local"); }
    public boolean isCityTripDevice(int index) {
        return hasCityTrip() && CityTopology.deviceOrigin(cityPlacement, index).name.equals("Sopron_fog2");
    }
    public String deviceMovementProfile(int index) { return isRandomCity() ? "random-city-" + movementStyle.key() : geographicRoute ? "geographic-route" : !routeCities.isEmpty() ? "city-destinations" : isCityTripDevice(index) ? cityTrip : "local"; }
    public double deviceSpeedMetersPerSecond(int index) { return isCityTripDevice(index) ? cityTripSpeed : speed; }
    public GeoLocation deviceStart(int index) {
        if (isRandomCity()) { return RandomCityMotion.initialPosition(randomCities(), seed, index); }
        return isCityTopology() && !geographicRoute ? CityTopology.deviceOrigin(cityPlacement, index).location() : start();
    }
    public DeviceWorkloadProfile deviceWorkload() { return deviceWorkload; }
    public String name() { return name; }
    public long seed() { return seed; }
    public String strategy() { return strategy; }
    public boolean isRandomCity() { return strategy.equals("random_city"); }
    private List<RandomCityMotion.City> randomCities() {
        List<RandomCityMotion.City> cities = new ArrayList<>();
        for (CityTopology.NodeSpec node : CityTopology.NODES) {
            if (node.level != 0) cities.add(new RandomCityMotion.City(node.name, node.latitude, node.longitude, cityCoverageKm * 1000));
        }
        return cities;
    }
    public boolean isRandomWalk() { return strategy.equals("random_walk"); }
    public boolean repeats() { return repeats; }
    public double speedMetersPerSecond() { return speed; }
    public double maximumSpeedMetersPerSecond() { return maximumSpeed; }
    public double radiusMeters() { return radius; }
    public GeoLocation start() { if (isRandomCity()) { return deviceStart(0); } return routeCities.isEmpty() ? new GeoLocation(latitude, longitude) : CityTopology.deviceOrigin(cityPlacement, 0).location(); }

    /** Creates an official strategy with fresh mutable state and metres-per-millisecond speed. */
    public MobilityStrategy movement(long limitMillis) { return movement(limitMillis, start()); }

    /** An opt-in controlled corridor; only devices starting at Sopron travel between cities.
     * The other devices retain the configured local strategy. Future waypoints stay in the
     * simulator and are never sent to prediction workers as features.
     */
    public MobilityStrategy movementForDevice(long limitMillis, int index) {
        if (isRandomCity()) {
            if (limitMillis <= 0 || limitMillis > simulationLimitMillis()) throw new IllegalArgumentException("Invalid simulation limit");
            return new RandomCityMobilityStrategy(new RandomCityMotion(randomCities(), seed, index, speed, maximumSpeed, movementStyle));
        }
        if (!isCityTripDevice(index)) { return movement(limitMillis, deviceStart(index)); }
        if (limitMillis <= 0 || limitMillis > simulationLimitMillis()) {
            throw new IllegalArgumentException("Invalid city trip simulation limit");
        }
        GeoLocation origin = deviceStart(index);
        GeoLocation destination = CityTopology.deviceOrigin("Szombathely_fog2", 0).location();
        double roundTrip = 2 * origin.calculateDistance(destination);
        int laps = (int) Math.ceil(cityTripSpeed * limitMillis / 1000.0 / roundTrip) + 2;
        ArrayList<GeoLocation> destinations = new ArrayList<>();
        for (int lap = 0; lap < laps; lap++) {
            destinations.add(new GeoLocation(destination.latitude, destination.longitude));
            destinations.add(new GeoLocation(origin.latitude, origin.longitude));
        }
        double perMillis = java.math.BigDecimal.valueOf(cityTripSpeed).movePointLeft(3).doubleValue();
        return new NomadicMobilityStrategy(origin, perMillis, destinations);
    }

    /** Translate local waypoint offsets to this device's city; each strategy owns fresh mutable state. */
    public MobilityStrategy movement(long limitMillis, GeoLocation origin) {
        if (isRandomCity()) { return movementForDevice(limitMillis, 0); }
        origin = new GeoLocation(origin.latitude, origin.longitude);
        if (limitMillis <= 0 || limitMillis > simulationLimitMillis()) {
            throw new IllegalArgumentException("Simulation limit must be positive and within the configured duration plus drain allowance");
        }
        double perMillis = java.math.BigDecimal.valueOf(speed).movePointLeft(3).doubleValue();
        if (isRandomWalk()) {
            double maxPerMillis = java.math.BigDecimal.valueOf(maximumSpeed).movePointLeft(3).doubleValue();
            return new RandomWalkMobilityStrategy(origin, perMillis, maxPerMillis, radius);
        }
        List<GeoLocation> route = new ArrayList<>();
        if (geographicRoute || !routeCities.isEmpty()) {
            if (origin.calculateDistance(points.get(0)) > 0.001) {
                throw new IllegalArgumentException("Absolute route origin differs from the configured start");
            }
            for (GeoLocation point : points) { route.add(new GeoLocation(point.latitude, point.longitude)); }
        }
        for (double[] offset : offsets) {
            GeoLocation point = new GeoLocation(origin.latitude, origin.longitude);
            if (offset[0] != 0) { point = point.nextLocation(Math.abs(offset[0]), offset[0] > 0 ? 90 : 270); }
            if (offset[1] != 0) { point = point.nextLocation(Math.abs(offset[1]), offset[1] > 0 ? 0 : 180); }
            route.add(point);
        }
        int laps = repeats ? Math.max(32, (int) Math.ceil(speed * limitMillis / 1000.0 / length) + 2) : 1;
        ArrayList<GeoLocation> destinations = new ArrayList<>();
        for (int lap = 0; lap < laps; lap++) {
            for (int i = 1; i < route.size(); i++) {
                GeoLocation point = route.get(i);
                destinations.add(new GeoLocation(point.latitude, point.longitude));
            }
        }
        return new NomadicMobilityStrategy(origin, perMillis, destinations);
    }

    public long durationMillis() { return durationMinutes * 60_000L; }
    public long drainMillis() { return drainMinutes * 60_000L; }
    public long simulationLimitMillis() { return durationMillis() + drainMillis(); }
    public int observationCount() { return durationMinutes + 1; }

    public double widthMeters() { if (isRandomCity()) { double[] b = RandomCityMotion.spawnBounds(randomCities()); return new GeoLocation((b[0]+b[1])/2,b[2]).calculateDistance(new GeoLocation((b[0]+b[1])/2,b[3])); } return isRandomWalk() ? 2 * radius : extent(0); }
    public double heightMeters() { if (isRandomCity()) { double[] b = RandomCityMotion.spawnBounds(randomCities()); return new GeoLocation(b[0],b[2]).calculateDistance(new GeoLocation(b[1],b[2])); } return isRandomWalk() ? 2 * radius : extent(1); }

    private double extent(int axis) {
        double min = 0;
        double max = 0;
        for (double[] point : offsets) { min = Math.min(min, point[axis]); max = Math.max(max, point[axis]); }
        if (geographicRoute || !routeCities.isEmpty()) {
            GeoLocation first = points.get(0);
            for (GeoLocation point : points) {
                double value = axis == 0
                        ? (point.longitude - first.longitude) * Math.cos(Math.toRadians(first.latitude)) * 111319.49
                        : (point.latitude - first.latitude) * 111319.49;
                min = Math.min(min, value); max = Math.max(max, value);
            }
        }
        return max - min;
    }

    /** Reports strategy-specific metadata without inventing a waypoint file or fixed random speed. */
    public String metadata() {
        String common = "\nduration_minutes=" + durationMinutes + "\ndrain_minutes=" + drainMinutes
                + "\nmobility_strategy=" + strategy
                + "\nroute_strategy=" + (isRandomCity() ? "RandomCityMobilityStrategy" : isRandomWalk() ? "RandomWalkMobilityStrategy" : "NomadicMobilityStrategy")
                + "\nroute_repeats=" + repeats + "\nstart_latitude_deg=" + start().latitude
                + "\nstart_longitude_deg=" + start().longitude;
        common += "\ninfrastructure=" + infrastructure + "\nbroker_policy=" + brokerPolicy + deviceWorkload.metadata(seed);
        if (isCityTopology()) {
            common += "\ncity_placement=" + cityPlacement + "\ncity_coverage_km=" + cityCoverageKm
                    + "\nnode_topology_file=node_topology.json\napplication_strategy=Pliant-reactive"
                    + "\nconnection_strategy=StableConnection"
                    + "\napplication_task_bytes=5120\napplication_instructions=480";
            if (hasCityTrip()) {
                common += "\ncity_trip=" + cityTrip + "\ncity_trip_speed_m_s=" + cityTripSpeed
                        + "\ncity_trip_repeats=true\ncity_trip_route_file=city_trip_waypoints.csv"
                        + "\ncity_trip_devices=devices_starting_at_Sopron_fog2";
            }
        }
        if (!routeCities.isEmpty()) { common += "\nroute_cities=" + String.join(";", routeCities); }
        if (geographicRoute) { common += "\nroute_latlon=" + geographicCoordinates(); }
        if (isRandomCity()) { return common + "\nspeed_min_m_s=" + speed + "\nspeed_max_m_s=" + maximumSpeed
                + RandomCityMotion.metadata(randomCities(), movementStyle); }
        return common + (isRandomWalk()
                ? "\nspeed_min_m_s=" + speed + "\nspeed_max_m_s=" + maximumSpeed + "\nradius_m=" + radius
                : "\nspeed_m_s=" + speed + "\nroute_file=route_waypoints.csv");
    }

    private String geographicCoordinates() {
        List<String> rows = new ArrayList<>();
        for (GeoLocation point : points) { rows.add(point.latitude + "," + point.longitude); }
        return String.join(";", rows);
    }

    /** Saves scene inputs separately from observations; no future random trajectory is generated. */
    public void save(Path directory) throws IOException {
        StringBuilder effective = new StringBuilder("scenario_name=").append(name)
                .append("\nseed=").append(seed).append("\nduration_minutes=").append(durationMinutes)
                .append("\ndrain_minutes=").append(drainMinutes);
        effective.append("\ninfrastructure=").append(infrastructure)
                .append("\nbroker_policy=").append(brokerPolicy)
                .append("\ndevice_workload=").append(deviceWorkload.key());
        if (isCityTopology()) {
            effective.append("\ncity_placement=").append(cityPlacement)
                    .append("\ncity_coverage_km=").append(cityCoverageKm);
            if (hasCityTrip()) {
                effective.append("\ncity_trip=").append(cityTrip)
                        .append("\ncity_trip_speed_m_s=").append(cityTripSpeed);
                GeoLocation a = CityTopology.deviceOrigin("Sopron_fog2", 0).location();
                GeoLocation b = CityTopology.deviceOrigin("Szombathely_fog2", 0).location();
                Files.writeString(directory.resolve("city_trip_waypoints.csv"),
                        "waypoint_index,node_id,latitude_deg,longitude_deg\n"
                        + "0,Sopron_fog2," + a.latitude + "," + a.longitude + "\n"
                        + "1,Szombathely_fog2," + b.latitude + "," + b.longitude + "\n"
                        + "2,Sopron_fog2," + a.latitude + "," + a.longitude + "\n");
            }
        }
        if (!legacy) {
            effective.append("\nmobility_strategy=").append(strategy)
                    .append("\nstart_latitude_deg=").append(latitude)
                    .append("\nstart_longitude_deg=").append(longitude);
        }
        if (isRandomCity()) {
            effective.append("\nmovement_style=").append(movementStyle.key())
                    .append("\nspeed_min_m_s=").append(speed).append("\nspeed_max_m_s=").append(maximumSpeed);
        } else if (isRandomWalk()) {
            effective.append("\nspeed_min_m_s=").append(speed)
                    .append("\nspeed_max_m_s=").append(maximumSpeed).append("\nradius_m=").append(radius);
        } else {
            effective.append("\nspeed_m_s=").append(speed);
            if (!legacy) { effective.append("\nroute_repeats=").append(repeats); }
            if (geographicRoute) {
                effective.append("\nroute_latlon=").append(geographicCoordinates());
                StringBuilder coordinates = new StringBuilder("waypoint_index,latitude_deg,longitude_deg\n");
                for (int i = 0; i < points.size(); i++) {
                    coordinates.append(i).append(',').append(points.get(i).latitude).append(',')
                            .append(points.get(i).longitude).append('\n');
                }
                Files.writeString(directory.resolve("route_waypoints.csv"), coordinates.toString());
                Files.writeString(directory.resolve("scenario-effective.properties"), effective.append('\n').toString());
                return;
            }
            if (!routeCities.isEmpty()) {
                effective.append("\nroute_cities=").append(String.join(";", routeCities));
                StringBuilder coordinates = new StringBuilder("waypoint_index,node_id,latitude_deg,longitude_deg\n");
                for (int i = 0; i < points.size(); i++) {
                    coordinates.append(i).append(',').append(routeCities.get(i)).append(',')
                            .append(points.get(i).latitude).append(',').append(points.get(i).longitude).append('\n');
                }
                Files.writeString(directory.resolve("route_waypoints.csv"), coordinates.toString());
                Files.writeString(directory.resolve("scenario-effective.properties"), effective.append('\n').toString());
                return;
            }
            effective.append("\nwaypoints_m=");
            StringBuilder coordinates = new StringBuilder("waypoint_index,east_m,north_m,latitude_deg,longitude_deg\n");
            for (int i = 0; i < offsets.size(); i++) {
                if (i > 0) { effective.append(';'); }
                double[] offset = offsets.get(i);
                GeoLocation point = points.get(i);
                effective.append(offset[0]).append(',').append(offset[1]);
                coordinates.append(i).append(',').append(offset[0]).append(',').append(offset[1])
                        .append(',').append(point.latitude).append(',').append(point.longitude).append('\n');
            }
            Files.writeString(directory.resolve("route_waypoints.csv"), coordinates.toString());
        }
        Files.writeString(directory.resolve("scenario-effective.properties"), effective.append('\n').toString());
    }
}
