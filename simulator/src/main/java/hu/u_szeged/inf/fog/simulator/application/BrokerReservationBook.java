package hu.u_szeged.inf.fog.simulator.application;

import java.util.HashMap;
import java.util.Map;

/** Bounded reservations for broker readiness; reservations never count as connected devices. */
public final class BrokerReservationBook {
    private final Map<String, Long> deadlines = new HashMap<>();

    public void reserve(String owner, long now, long until) {
        if (owner == null || owner.isBlank() || now < 0 || until <= now) {
            throw new IllegalArgumentException("A broker reservation needs an owner and a future deadline");
        }
        deadlines.put(owner, until);
    }

    public void release(String owner) { deadlines.remove(owner); }

    public boolean hasLiveReservations(long now) {
        deadlines.values().removeIf(deadline -> deadline <= now);
        return !deadlines.isEmpty();
    }
}
