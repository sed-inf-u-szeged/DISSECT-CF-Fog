package hu.u_szeged.inf.fog.simulator.prediction.mobility;

import java.nio.file.Files;
import org.junit.jupiter.api.Test;

class BrokerCompletionBoundaryTest {
    @Test void finalConnectionAccountingAndUnsettledGuards() throws Exception {
        BrokerCompletionBoundaryCheck.runAll(Files.createTempDirectory("broker-finish-test-"));
    }
}
