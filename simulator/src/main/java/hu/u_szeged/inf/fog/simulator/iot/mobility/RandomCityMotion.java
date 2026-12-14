package hu.u_szeged.inf.fog.simulator.iot.mobility;

import java.util.ArrayList;
import java.util.List;
import java.util.Random;

/** Seeded destination travel with correlated local variation. No prediction/model state is used. */
public final class RandomCityMotion {
    public static final String VERSION = "random-city-v1";
    public static final long STEP_MS = 10000;
    private static final double EARTH_M = 6378137;
    public enum Style {
        SMOOTH(.92, 4, 12, .03), BALANCED(.80, 14, 38, .10), VARIED(.65, 26, 65, .20);
        final double memory, turnNoise, maxOffset, speedNoise;
        Style(double memory, double turnNoise, double maxOffset, double speedNoise) {
            this.memory = memory; this.turnNoise = turnNoise; this.maxOffset = maxOffset; this.speedNoise = speedNoise;
        }
        public static Style parse(String value) {
            for (Style style : values()) if (style.key().equals(value)) return style;
            throw new IllegalArgumentException("movement_style must be smooth, balanced or varied");
        }
        public String key() { return name().toLowerCase(java.util.Locale.ROOT); }
        public String metadata() {
            return "\nmovement_style=" + key() + "\nmovement_heading_memory=" + memory
                    + "\nmovement_turn_noise_deg=" + turnNoise + "\nmovement_max_offset_deg=" + maxOffset
                    + "\nmovement_speed_noise=" + speedNoise;
        }
    }
    public static final class City {
        public final String name;
        public final double lat, lon, radius;
        public City(String name, double lat, double lon, double radius) {
            if (name == null || !Double.isFinite(lat) || !Double.isFinite(lon) || !Double.isFinite(radius)
                    || lat < 40 || lat > 55 || lon < 5 || lon > 30 || radius <= 0 || radius > 100000)
                throw new IllegalArgumentException("Invalid city geometry");
            this.name = name; this.lat = lat; this.lon = lon; this.radius = radius;
        }
        GeoLocation location() { return new GeoLocation(lat, lon); }
    }
    private final List<City> cities;
    private final Style style;
    private final double minimumSpeed, maximumSpeed;
    private final Random destinationRandom, motionRandom, pauseRandom;
    private GeoLocation position, target, segmentStart;
    private double offset, speedFraction, segmentBearing, segmentSpeed;
    private long segmentDuration, segmentElapsed, pauseRemaining;
    private boolean segmentArrives;
    private String destination;
    private long destinationsChosen;

    public RandomCityMotion(List<City> cities, long seed, int device, double minimumSpeed,
                            double maximumSpeed, Style style) {
        if (cities == null || cities.isEmpty() || device < 0 || style == null
                || !Double.isFinite(minimumSpeed) || !Double.isFinite(maximumSpeed)
                || minimumSpeed < 0 || maximumSpeed < minimumSpeed || maximumSpeed > 50)
            throw new IllegalArgumentException("Invalid random city motion configuration");
        this.cities = new ArrayList<>(cities); this.style = style;
        this.minimumSpeed = minimumSpeed; this.maximumSpeed = maximumSpeed;
        position = initialPosition(cities, seed, device);
        destinationRandom = stream(seed, device, 2);
        motionRandom = stream(seed, device, 3);
        pauseRandom = stream(seed, device, 4);
        speedFraction = motionRandom.nextDouble();
    }
    private static Random stream(long seed, int device, long stream) {
        long x = seed ^ (0x9E3779B97F4A7C15L * (device + 1L)) ^ (0xD1B54A32D192ED03L * stream);
        x = (x ^ (x >>> 30)) * 0xBF58476D1CE4E5B9L;
        x = (x ^ (x >>> 27)) * 0x94D049BB133111EBL;
        return new Random(x ^ (x >>> 31));
    }
    /** Latitude/longitude envelope of fog disks plus 10 km. Only initial positions use this bound. */
    public static double[] spawnBounds(List<City> cities) {
        if (cities == null || cities.isEmpty()) throw new IllegalArgumentException("No fog destinations");
        double south = 90, north = -90, west = 180, east = -180;
        for (City city : cities) {
            double angular = (city.radius + 10000) / EARTH_M;
            double latDelta = Math.toDegrees(angular);
            double lonDelta = Math.toDegrees(Math.asin(Math.sin(angular) / Math.cos(Math.toRadians(city.lat))));
            south = Math.min(south, city.lat - latDelta); north = Math.max(north, city.lat + latDelta);
            west = Math.min(west, city.lon - lonDelta); east = Math.max(east, city.lon + lonDelta);
        }
        return new double[] {south, north, west, east};
    }
    public static GeoLocation initialPosition(List<City> cities, long seed, int device) {
        if (device < 0) throw new IllegalArgumentException("Negative device index");
        double[] b = spawnBounds(cities); Random random = stream(seed, device, 1);
        double sinLat = Math.sin(Math.toRadians(b[0])) + random.nextDouble()
                * (Math.sin(Math.toRadians(b[1])) - Math.sin(Math.toRadians(b[0])));
        return new GeoLocation(Math.toDegrees(Math.asin(sinLat)), b[2] + random.nextDouble() * (b[3] - b[2]));
    }
    private void chooseDestination() {
        // Uniform with replacement, including the previous/current city. Never filter by time remaining.
        City city = cities.get(destinationRandom.nextInt(cities.size()));
        destination = city.name; destinationsChosen++;
        double cap = .8 * city.radius / EARTH_M;
        double distance = EARTH_M * Math.acos(1 - destinationRandom.nextDouble() * (1 - Math.cos(cap)));
        target = city.location().nextLocation(distance, destinationRandom.nextDouble() * 360);
    }
    private static double bearing(GeoLocation from, GeoLocation to) {
        double a = Math.toRadians(from.latitude), b = Math.toRadians(to.latitude);
        double d = Math.toRadians(to.longitude - from.longitude);
        return Math.toDegrees(Math.atan2(Math.sin(d) * Math.cos(b),
                Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(d)));
    }
    private void planSegment() {
        segmentStart = copy(position); segmentElapsed = 0; segmentDuration = STEP_MS; segmentArrives = false;
        if (pauseRemaining > 0) {
            segmentDuration = Math.min(STEP_MS, pauseRemaining); pauseRemaining -= segmentDuration;
            segmentSpeed = 0; return;
        }
        if (target == null) chooseDestination();
        // Reflection keeps the speed fraction bounded without accumulating probability at either limit.
        double fraction = (speedFraction + motionRandom.nextGaussian() * style.speedNoise) % 2;
        if (fraction < 0) fraction += 2;
        speedFraction = fraction > 1 ? 2 - fraction : fraction;
        segmentSpeed = minimumSpeed + speedFraction * (maximumSpeed - minimumSpeed);
        offset = Math.max(-style.maxOffset, Math.min(style.maxOffset,
                style.memory * offset + Math.sqrt(1 - style.memory * style.memory)
                        * style.turnNoise * motionRandom.nextGaussian()));
        double distance = position.calculateDistance(target);
        double travel = segmentSpeed * STEP_MS / 1000;
        segmentBearing = bearing(position, target);
        if (distance <= travel && segmentSpeed > 0) {
            segmentDuration = Math.max(1, (long) Math.ceil(distance / segmentSpeed * 1000));
            segmentSpeed = distance * 1000 / segmentDuration;
            segmentArrives = true;
        } else {
            // Progress toward the retained destination, with reduced wandering close to arrival.
            segmentBearing += offset * Math.min(1, distance / 2000);
        }
    }
    /** Fixed internal steps and partial-segment interpolation make call partitioning irrelevant. */
    public GeoLocation advance(long milliseconds) {
        if (milliseconds < 0) throw new IllegalArgumentException("Negative movement interval");
        long remaining = milliseconds;
        while (remaining > 0) {
            if (segmentDuration == 0) planSegment();
            long delta = Math.min(remaining, segmentDuration - segmentElapsed);
            segmentElapsed += delta; remaining -= delta;
            position = segmentStart.nextLocation(segmentSpeed * segmentElapsed / 1000, segmentBearing);
            if (segmentElapsed == segmentDuration) {
                if (segmentArrives) {
                    position = copy(target); target = null; offset = 0;
                    pauseRemaining = pauseRandom.nextDouble() < .25 ? (1 + pauseRandom.nextInt(12)) * STEP_MS : 0;
                }
                segmentDuration = 0;
            }
        }
        return copy(position);
    }
    private static GeoLocation copy(GeoLocation p) { return new GeoLocation(p.latitude, p.longitude); }
    public GeoLocation position() { return copy(position); }
    public double speedMetersPerSecond() { return segmentSpeed; }
    // For simulator diagnostics/regressions only; destinations are never predictor input features.
    public String destination() { return destination; }
    public long destinationsChosen() { return destinationsChosen; }
    public static String metadata(List<City> cities, Style style) {
        double[] b = spawnBounds(cities);
        return "\nmovement_algorithm=" + VERSION + style.metadata()
                + "\nmovement_step_ms=" + STEP_MS + "\nmovement_rng=per-device-split-streams-java-random"
                + "\nspawn_distribution=uniform-spherical-area-envelope\nspawn_padding_m=10000"
                + "\nspawn_south_deg=" + b[0] + "\nspawn_north_deg=" + b[1]
                + "\nspawn_west_deg=" + b[2] + "\nspawn_east_deg=" + b[3]
                + "\ndestination_selection=uniform-fog-cities-with-replacement"
                + "\ndestination_target_radius_fraction=0.8\narrival_pause_probability=0.25"
                + "\narrival_pause_min_ms=10000\narrival_pause_max_ms=120000";
    }
}
