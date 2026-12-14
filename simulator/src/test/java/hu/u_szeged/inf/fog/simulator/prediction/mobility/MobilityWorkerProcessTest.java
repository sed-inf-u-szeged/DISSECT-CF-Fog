package hu.u_szeged.inf.fog.simulator.prediction.mobility;

import static org.junit.jupiter.api.Assertions.*;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class MobilityWorkerProcessTest {
    @TempDir Path root;

    private MobilityWorkerProcess worker(String mode, String index, int timeout) throws Exception {
        String java = Path.of(System.getProperty("java.home"), "bin", "java").toString();
        String classes = Path.of(Fixture.class.getProtectionDomain().getCodeSource().getLocation().toURI()).toString();
        return new MobilityWorkerProcess(List.of(java, "-cp", classes, Fixture.class.getName(),
                mode, root.toString(), index), root.resolve(index + ".log"), timeout);
    }

    @Test void independentProcessesRendezvousAndKeepDeviceRouting() throws Exception {
        try (var first = worker("rendezvous", "0", 5); var second = worker("rendezvous", "1", 5)) {
            first.ready(); second.ready();
            assertNotEquals(first.pid(), second.pid());
            var a = first.submit(0, "OBS", "{}");
            var b = second.submit(1, "OBS", "{}");
            assertEquals(List.of("WAIT\t60000"), a.get(8, TimeUnit.SECONDS));
            assertEquals(List.of("WAIT\t60000"), b.get(8, TimeUnit.SECONDS));
            var c = first.submit(2, "OBS", "{}");
            var d = first.submit(4, "OBS", "{}");
            assertEquals(List.of("WAIT\t60000"), c.get(8, TimeUnit.SECONDS));
            assertEquals(List.of("WAIT\t60000"), d.get(8, TimeUnit.SECONDS));
        }
    }

    @Test void foreignReplyAndUnexpectedEofFailTheTransaction() throws Exception {
        for (String mode : List.of("foreign", "eof")) {
            try (var process = worker(mode, mode, 2)) {
                process.ready();
                assertThrows(ExecutionException.class, () -> process.submit(0, "OBS", "{}").get(5, TimeUnit.SECONDS));
            }
        }
    }

    @Test void timeoutAndCancellationTerminateTheOwnedProcess() throws Exception {
        var process = worker("hang", "timeout", 1);
        long pid = process.pid();
        try {
            process.ready();
            assertThrows(ExecutionException.class, () -> process.submit(0, "OBS", "{}").get(4, TimeUnit.SECONDS));
        } finally { process.close(); }
        assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
        var cancelled = worker("hang", "cancel", 10);
        cancelled.ready();
        cancelled.submit(0, "OBS", "{}");
        long cancelledPid = cancelled.pid();
        cancelled.close(); cancelled.close();
        assertFalse(ProcessHandle.of(cancelledPid).map(ProcessHandle::isAlive).orElse(false));
        assertThrows(IllegalStateException.class, () -> cancelled.submit(0, "OBS", "{}"));
    }

    /** Separate JVM so these tests exercise real pipes and process cleanup. */
    public static class Fixture {
        public static void main(String[] args) throws Exception {
            System.out.println("READY\tMOBILITY_MULTI_CLOSED_LOOP_V1"); System.out.flush();
            var input = new BufferedReader(new InputStreamReader(System.in));
            String line;
            while ((line = input.readLine()) != null) {
                if (line.equals("END")) return;
                int id = Integer.parseInt(line.split("\t")[1]);
                input.readLine(); input.readLine();
                if (args[0].equals("eof")) return;
                if (args[0].equals("hang")) Thread.sleep(60000);
                if (args[0].equals("foreign")) id++;
                if (args[0].equals("rendezvous")) {
                    Path dir = Path.of(args[1]);
                    Files.writeString(dir.resolve(args[2] + ".ready"), "ready");
                    Path other = dir.resolve((args[2].equals("0") ? "1" : "0") + ".ready");
                    long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
                    while (!Files.exists(other) && System.nanoTime() < until) Thread.sleep(10);
                    if (!Files.exists(other)) throw new IllegalStateException("Other worker never ran concurrently");
                }
                System.out.println("DEVICE\t" + id + "\tWAIT\t60000"); System.out.flush();
            }
        }
    }
}
