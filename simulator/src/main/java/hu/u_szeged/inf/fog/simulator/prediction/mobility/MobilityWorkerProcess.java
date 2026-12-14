package hu.u_szeged.inf.fog.simulator.prediction.mobility;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** One isolated predictor process. Only pipe I/O runs off the simulation thread. */
public final class MobilityWorkerProcess implements AutoCloseable {
    // Finalizing a partition and tearing down its native ML runtime are separate
    // operations. Neither timeout changes simulated time or prediction budgets.
    private static final int FINISH_TIMEOUT_SECONDS = 300;
    private static final int EXIT_TIMEOUT_SECONDS = 300;
    private final Process process;
    private final BufferedReader replies;
    private final BufferedWriter requests;
    private final ExecutorService io;
    private final ExecutorService reader;
    private final int timeoutSeconds;
    private final int finishTimeoutSeconds;
    private final int exitTimeoutSeconds;
    private final Path workerLog;
    private final Path exitReport;
    private volatile boolean closed;

    public MobilityWorkerProcess(List<String> command, Path log, int timeoutSeconds) throws IOException {
        this(command, log, timeoutSeconds, FINISH_TIMEOUT_SECONDS, EXIT_TIMEOUT_SECONDS);
    }

    // Package access allows real-process regression tests with short deadlines.
    MobilityWorkerProcess(List<String> command, Path log, int timeoutSeconds,
            int finishTimeoutSeconds, int exitTimeoutSeconds) throws IOException {
        if (timeoutSeconds < 1 || timeoutSeconds > 300) throw new IllegalArgumentException("Invalid worker timeout");
        if (finishTimeoutSeconds < 1 || finishTimeoutSeconds > 3600
                || exitTimeoutSeconds < 1 || exitTimeoutSeconds > 3600) {
            throw new IllegalArgumentException("Invalid worker finish or exit timeout");
        }
        this.timeoutSeconds = timeoutSeconds;
        this.finishTimeoutSeconds = finishTimeoutSeconds;
        this.exitTimeoutSeconds = exitTimeoutSeconds;
        workerLog = log.toAbsolutePath().normalize();
        exitReport = workerLog.resolveSibling(workerLog.getFileName() + ".exit.properties");
        process = new ProcessBuilder(command).redirectError(log.toFile()).start();
        replies = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));
        requests = new BufferedWriter(new OutputStreamWriter(process.getOutputStream(), StandardCharsets.UTF_8));
        io = Executors.newSingleThreadExecutor(r -> daemon(r, "mobility-worker-" + process.pid()));
        reader = Executors.newSingleThreadExecutor(r -> daemon(r, "mobility-worker-reader-" + process.pid()));
    }

    private static Thread daemon(Runnable action, String name) {
        Thread thread = new Thread(action, name);
        thread.setDaemon(true);
        return thread;
    }

    public long pid() { return process.pid(); }

    private String receive(int seconds) throws Exception {
        Future<String> task = reader.submit(replies::readLine);
        try {
            String line = task.get(seconds, TimeUnit.SECONDS);
            if (line == null || line.length() > 8192) throw new IOException("Worker EOF or oversized reply");
            return line;
        } catch (Exception error) {
            task.cancel(true);
            terminate();
            throw error;
        }
    }

    public void ready() throws Exception {
        if (!"READY\tMOBILITY_MULTI_CLOSED_LOOP_V1".equals(receive(120))) {
            throw new IOException("Invalid multi-device worker readiness");
        }
    }

    /** Transactions remain ordered within a worker; different workers can compute concurrently. */
    public Future<List<String>> submit(int device, String observation, String control) {
        if (closed) throw new IllegalStateException("Worker is closed");
        return io.submit(() -> {
            requests.write("DEVICE\t" + device); requests.newLine();
            requests.write(observation); requests.newLine();
            requests.write("CONTROL\t" + control); requests.newLine(); requests.flush();
            String prefix = "DEVICE\t" + device + "\t";
            List<String> result = new ArrayList<>();
            for (int i = 0; i < 5; i++) {
                String line = receive(timeoutSeconds);
                if (!line.startsWith(prefix)) throw new IOException("Worker reply belongs to another device");
                String payload = line.substring(prefix.length());
                result.add(payload);
                if (!payload.startsWith("COMPARISON\t") && !payload.startsWith("LIFECYCLE\t")) return result;
            }
            throw new IOException("Too many worker response frames");
        });
    }

    /** Called after all submitted transactions were joined by the simulation thread. */
    public void finish(int ownedDevices, int observations) throws Exception {
        if (closed) throw new IllegalStateException("Worker is closed");
        long started = System.nanoTime();
        boolean done = false;
        String phase = "WAITING_FOR_DONE";
        try {
            writeExitReport(phase, done, ownedDevices, observations, started, null);
            requests.write("END"); requests.newLine(); requests.flush();
            String expected = "DONE\t" + ownedDevices + "\t" + ((long) ownedDevices * observations)
                    + "\t" + ((long) ownedDevices * (observations - 9));
            String received;
            try {
                received = receive(finishTimeoutSeconds);
            } catch (TimeoutException error) {
                phase = "DONE_TIMEOUT";
                throw new IOException("Worker completion confirmation timed out after "
                        + finishTimeoutSeconds + " seconds", error);
            }
            if (!expected.equals(received)) {
                phase = "INVALID_DONE";
                throw new IOException("Incomplete worker partition: expected " + expected + "; received " + received);
            }
            done = true;
            phase = "WAITING_FOR_EXIT";
            writeExitReport(phase, done, ownedDevices, observations, started, null);
            requests.close();
            if (!process.waitFor(exitTimeoutSeconds, TimeUnit.SECONDS)) {
                phase = "EXIT_TIMEOUT";
                throw new IOException("Worker exit timed out after " + exitTimeoutSeconds
                        + " seconds after valid DONE; worker did not exit within the deadline");
            }
            int code = process.exitValue();
            if (code != 0) {
                phase = "NONZERO_EXIT";
                throw new IOException("Worker exited with nonzero code " + code
                        + " (0x" + Integer.toHexString(code) + ") after valid DONE");
            }
            phase = "COMPLETE";
            writeExitReport(phase, done, ownedDevices, observations, started, null);
        } catch (Exception error) {
            if (error instanceof InterruptedException) Thread.currentThread().interrupt();
            if (phase.startsWith("WAITING_") || phase.equals("COMPLETE")) phase = "FAILED_" + phase;
            IOException failure = new IOException("Worker finish failed [" + phase + ", pid=" + process.pid()
                    + ", ownedDevices=" + ownedDevices + "]: " + error.getMessage()
                    + "; log=" + workerLog + "; exitReport=" + exitReport, error);
            try {
                writeExitReport(phase, done, ownedDevices, observations, started, failure.toString());
            } catch (IOException reportError) {
                failure.addSuppressed(reportError);
            }
            throw failure;
        }
    }

    private void writeExitReport(String phase, boolean done, int devices, int observations,
            long started, String error) throws IOException {
        Properties report = new Properties();
        report.setProperty("phase", phase);
        report.setProperty("pid", Long.toString(process.pid()));
        report.setProperty("owned_devices", Integer.toString(devices));
        report.setProperty("expected_observations", Long.toString((long) devices * observations));
        report.setProperty("expected_prediction_origins", Long.toString((long) devices * (observations - 9)));
        report.setProperty("done_validated", Boolean.toString(done));
        report.setProperty("finish_timeout_seconds", Integer.toString(finishTimeoutSeconds));
        report.setProperty("exit_timeout_seconds", Integer.toString(exitTimeoutSeconds));
        report.setProperty("finish_elapsed_ms", Long.toString(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)));
        report.setProperty("worker_log", workerLog.toString());
        if (!process.isAlive()) {
            int code = process.exitValue();
            report.setProperty("exit_code", Integer.toString(code));
            report.setProperty("exit_code_hex", "0x" + Integer.toHexString(code));
        }
        if (error != null) report.setProperty("error", error);
        try (var output = Files.newOutputStream(exitReport)) {
            report.store(output, "Mobility worker completion and process exit diagnostics");
        }
    }

    private void terminate() {
        process.descendants().forEach(child -> { if (child.isAlive()) child.destroyForcibly(); });
        if (process.isAlive()) process.destroyForcibly();
    }

    @Override public void close() throws IOException {
        if (closed) return;
        closed = true;
        terminate();
        io.shutdownNow(); reader.shutdownNow();
        try { process.waitFor(5, TimeUnit.SECONDS); }
        catch (InterruptedException error) { Thread.currentThread().interrupt(); }
        // A forced termination may leave buffered bytes in a now-closed pipe.
        // Completion is checked by finish(); cleanup must not mask the real failure.
        try { requests.close(); } catch (IOException ignored) { }
        try { replies.close(); } catch (IOException ignored) { }
    }
}

