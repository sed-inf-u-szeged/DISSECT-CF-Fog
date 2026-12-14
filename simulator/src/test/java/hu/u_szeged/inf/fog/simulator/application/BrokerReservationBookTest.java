package hu.u_szeged.inf.fog.simulator.application;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class BrokerReservationBookTest {
    @Test void reservationsExpireAtTheirDeadline() {
        BrokerReservationBook book = new BrokerReservationBook();
        book.reserve("device-0", 1000, 91000);
        assertTrue(book.hasLiveReservations(90999));
        assertFalse(book.hasLiveReservations(91000));
    }
    @Test void oneDeviceCannotReleaseAnotherDevicesReservation() {
        BrokerReservationBook book = new BrokerReservationBook();
        book.reserve("device-0", 1000, 91000); book.reserve("device-9", 2000, 92000);
        book.release("device-0");
        assertTrue(book.hasLiveReservations(91000));
        assertFalse(book.hasLiveReservations(92000));
    }
    @Test void renewalReplacesTheOldDeadlineAndCancellationReleasesIt() {
        BrokerReservationBook book = new BrokerReservationBook();
        book.reserve("device-0", 1000, 91000); book.reserve("device-0", 61000, 151000);
        assertTrue(book.hasLiveReservations(91000));
        book.release("device-0"); assertFalse(book.hasLiveReservations(92000));
    }
    @Test void invalidOrAlreadyExpiredReservationsAreRejected() {
        BrokerReservationBook book = new BrokerReservationBook();
        assertThrows(IllegalArgumentException.class, () -> book.reserve("", 0, 10));
        assertThrows(IllegalArgumentException.class, () -> book.reserve("d", 10, 10));
        assertThrows(IllegalArgumentException.class, () -> book.reserve("d", -1, 10));
    }
}
