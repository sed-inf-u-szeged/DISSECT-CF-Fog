package hu.u_szeged.inf.fog.simulator.demo.simple;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.Reader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Independent U03 task-byte regression, without changing existing duration tests. */
class MobilityTaskByteAccountingTest {
    @TempDir
    Path temporary;

    @Test
    void taskInputBytesConserveRealInputsForBothMovementStrategies() throws Exception {
        Path resources = Path.of("src/main/resources/demo").toAbsolutePath();
        if (!Files.isDirectory(resources)) {
            resources = Path.of("simulator/src/main/resources/demo").toAbsolutePath();
        }
        for (String name : new String[] {"nomadic", "random-walk"}) {
            Path scenario = temporary.resolve(name + ".properties");
            Files.writeString(scenario,
                    Files.readString(resources.resolve("mobility/official-" + name + ".properties"))
                            + "\nduration_minutes=232\n");
            Path output = temporary.resolve(name);
            Path log = temporary.resolve(name + ".log");
            String java = Path.of(System.getProperty("java.home"), "bin", "java").toString();
            String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
            ProcessBuilder builder = new ProcessBuilder(java, "-cp", classpath,
                    MobilityPredictionSimulation.class.getName(), "--no-ui", "--scenario=" + scenario,
                    resources.resolve("LPDS_original.xml").toString(), output.toString());
            builder.environment().remove("MOBILITY_SHADOW_PYTHON");
            builder.environment().remove("MOBILITY_SHADOW_SCRIPT");
            builder.environment().remove("MOBILITY_SHADOW_MODEL");
            Process process = builder.redirectErrorStream(true).redirectOutput(log.toFile()).start();
            try {
                assertTrue(process.waitFor(60, TimeUnit.SECONDS), "Simulation timed out");
                assertEquals(0, process.exitValue(), Files.readString(log));
            } finally {
                if (process.isAlive()) { process.destroyForcibly().waitFor(); }
            }
            List<Path> runs;
            try (Stream<Path> paths = Files.list(output)) {
                runs = paths.filter(Files::isDirectory).collect(Collectors.toList());
            }
            assertEquals(1, runs.size());
            Path run = runs.get(0);
            Properties result = new Properties();
            try (Reader reader = Files.newBufferedReader(run.resolve("run.properties"))) { result.load(reader); }
            assertEquals("passed", result.getProperty("accounting_check"));
            assertEquals("23100", result.getProperty("generated_bytes"));
            assertTaskByteAccounting(run, Long.parseLong(result.getProperty("generated_bytes")));
        }
    }

    private void assertTaskByteAccounting(Path run, long generated) throws Exception {
        List<String> lines = Files.readAllLines(run.resolve("node_load.csv"));
        List<String> columns = Arrays.asList(lines.get(0).split(","));
        int running = columns.indexOf("running_task_bytes"), completed = columns.indexOf("completed_task_bytes");
        assertTrue(running >= 0 && completed >= 0);
        long finalBytes = 0, finalTasks = 0;
        boolean sawRunning = false;
        Map<String, Long> previous = new HashMap<>();
        for (String line : lines.subList(1, lines.size())) {
            String[] row = line.split(",");
            long active = Long.parseLong(row[running]), finished = Long.parseLong(row[completed]);
            long count = Long.parseLong(row[columns.indexOf("running_tasks")]);
            assertTrue(active >= 0 && finished >= previous.getOrDefault(row[columns.indexOf("node")], 0L));
            assertEquals(count == 0, active == 0);
            assertEquals(Long.parseLong(row[columns.indexOf("assigned_to_compute_bytes")]), active + finished);
            previous.put(row[columns.indexOf("node")], finished);
            sawRunning |= active > 0;
            if (row[columns.indexOf("sample_kind")].equals("FINAL")) {
                assertEquals(0, active);
                finalBytes += finished;
                finalTasks += Long.parseLong(row[columns.indexOf("completed_tasks")]);
            }
        }
        assertTrue(sawRunning, "Expected an in-progress task before completion");
        assertEquals(generated, finalBytes);
        assertTrue(finalBytes < finalTasks * 250, "Partial tasks must retain their real input size");
    }
}
