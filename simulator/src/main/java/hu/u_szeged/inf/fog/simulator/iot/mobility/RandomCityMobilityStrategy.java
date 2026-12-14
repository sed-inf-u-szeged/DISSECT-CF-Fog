package hu.u_szeged.inf.fog.simulator.iot.mobility;

import hu.u_szeged.inf.fog.simulator.iot.Device;

/** Simulator adapter: sampling frequency is milliseconds, inherited speed is metres/ms. */
public final class RandomCityMobilityStrategy extends MobilityStrategy {
    private final RandomCityMotion motion;
    public RandomCityMobilityStrategy(RandomCityMotion motion) {
        this.motion = motion;
        startPosition = motion.position(); currentPosition = motion.position();
    }
    @Override public GeoLocation move(Device device) {
        currentPosition = motion.advance(device.freq);
        speed = motion.speedMetersPerSecond() / 1000;
        return currentPosition;
    }
}
