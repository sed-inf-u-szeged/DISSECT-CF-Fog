package hu.u_szeged.inf.fog.simulator.prediction.balance;

import org.junit.jupiter.api.Test;

/** Keeps the standalone installer regression in the normal Maven test suite. */
class CapacityResourceBoundaryTest {
    @Test void exhaustedHostResourceBoundary() {
        CapacityResourceBoundaryCheck.runAll();
    }
}
