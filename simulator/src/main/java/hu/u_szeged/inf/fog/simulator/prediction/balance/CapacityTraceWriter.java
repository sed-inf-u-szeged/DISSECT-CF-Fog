package hu.u_szeged.inf.fog.simulator.prediction.balance;

import static hu.u_szeged.inf.fog.simulator.prediction.balance.CapacityTraceJson.*;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.u_szeged.inf.fog.simulator.application.CapacityLifecycleExecutor;
import hu.u_szeged.inf.fog.simulator.application.CapacityStartExecutor;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/** Append-only causal journal. A flushed plan is not evidence that native execution succeeded. */
public final class CapacityTraceWriter implements PredictiveCapacityController.Recorder, AutoCloseable {
    public static final String FILE_NAME = "capacity-control-trace.jsonl";
    private final String runId;
    private final Set<String> nodeIds;
    private final BufferedWriter writer;
    private final MessageDigest digest;
    private final Map<String, String> receipts = new HashMap<>();
    private String pending;
    private long planned, applied, lastTime = -1;
    private long writtenBytes;
    private int eventCount;
    private boolean ended, closed, failed;

    public CapacityTraceWriter(Path output, String runId, CapacityControlConfig config, List<String> nodeIds) throws IOException {
        if (runId == null || runId.isBlank() || nodeIds.isEmpty() || new HashSet<>(nodeIds).size() != nodeIds.size()
                || nodeIds.stream().anyMatch(id -> id == null || id.isBlank())) {
            throw new IllegalArgumentException("Invalid trace identity/scope");
        }
        this.runId = runId; this.nodeIds = Set.copyOf(nodeIds);
        try { digest = MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
        JSONObject header = obj("type", "HEADER", "schema_version", 1, "run_id", runId,
                "mode", "predictive-capacity-v1", "node_ids", array(nodeIds),
                "units", obj("time", "simulation_ms", "queue", "bytes", "processing", "native_processing_units_per_ms",
                        "memory", "bytes", "capacity", "compute_instance_count_with_node_specific_spec"),
                "semantics", obj("mobility", "SELECTED_POINT_TO_POINT_COVERAGE_NOT_PATH_CROSSINGS",
                        "workload", "PREDICTED_QUEUED_BYTES_NOT_ARRIVING_BYTES",
                        "arriving_bytes", "NOT_ESTIMATED", "energy_optimization", false,
                        "results", "OBSERVED_AT_CONTROL_BOUNDARY", "missing", "UNKNOWN_NOT_ZERO"),
                "config", obj("processing_budget_per_ms", config.budget.processingPerMs,
                        "memory_budget_bytes", config.budget.memoryBytes, "clearance_target_ms", config.demand.clearanceTargetMs,
                        "forecast_horizon_ms", config.demand.forecastHorizonMs, "scale_down_hold_ms", config.demand.scaleDownHoldMs,
                        "cooldown_ms", config.demand.cooldownMs,
                        "idle_reclaim_after_ms", config.demand.idleReclaimAfterMs,
                        "starvation_wait_ms", config.demand.starvationWaitMs, "max_instances_per_node", config.demand.maxInstancesPerNode,
                        "max_task_batches", config.demand.maxTaskBatches, "startup_delay_ms", config.startupDelayMs,
                        "drain_grace_ms", config.drainGraceMs, "boundary_margin_meters", config.boundaryMarginMeters));
        writer = Files.newBufferedWriter(output.resolve(FILE_NAME), StandardCharsets.UTF_8, StandardOpenOption.CREATE_NEW);
        try { append(header, true); }
        catch (RuntimeException e) { try { writer.close(); } catch (IOException close) { e.addSuppressed(close); } throw e; }
    }

    @Override public void planned(String id, CapacityBalancePolicy.Plan plan,
            List<PredictiveCapacityController.DeviceInput> devices, boolean samplingEnded, boolean producersSettled,
            Set<String> terminalQuietNodes, CapacityLifecycleExecutor execution) {
        active();
        if (pending != null || !id.equals(runId + "/capacity/" + planned) || !plan.runId.equals(runId)
                || plan.decisionMs != Timed.getFireCount() || plan.decisionMs <= lastTime) {
            throw new IllegalArgumentException("Trace decision order/identity differs");
        }
        Set<String> scope = new HashSet<>();
        JSONArray nodes = new JSONArray(), mobility = new JSONArray();
        for (CapacityBalancePolicy.NodeAllocation n : plan.nodes) {
            if (!scope.add(n.demand.input.node.nodeId)) { throw new IllegalArgumentException("Duplicate trace node"); }
            nodes.put(allocation(n, execution.drainingInstanceIds(n.demand.input.node.nodeId)));
        }
        if (!scope.equals(nodeIds) || !scope.containsAll(terminalQuietNodes)) { throw new IllegalArgumentException("Trace node scope differs"); }
        List<MobilityForecastAdapter.Result> signals = plan.nodes.get(0).demand.input.mobility;
        if (signals.size() != devices.size()) { throw new IllegalArgumentException("Trace device scope differs"); }
        for (int i = 0; i < signals.size(); i++) { mobility.put(mobility(signals.get(i), devices.get(i))); }
        JSONObject record = obj("type", "PLAN", "run_id", runId, "sequence", planned, "decision_id", id,
                "at_ms", plan.decisionMs, "sampling_ended", samplingEnded, "producers_settled", producersSettled,
                "terminal_quiet_nodes", array(new ArrayList<>(new java.util.TreeSet<>(terminalQuietNodes))),
                "budget", obj("processing_per_ms", plan.budget.processingPerMs, "memory_bytes", plan.budget.memoryBytes,
                        "charged_processing_per_ms", plan.chargedProcessingPerMs, "charged_memory_bytes", plan.chargedMemoryBytes,
                        "additional_processing_per_ms", plan.proposedAdditionalProcessingPerMs,
                        "additional_memory_bytes", plan.proposedAdditionalMemoryBytes,
                        "existing_budget_exceeded", plan.existingBudgetExceeded, "commitments_known", plan.commitmentsKnown),
                "mobility", mobility, "nodes", nodes);
        append(record, true);
        pending = id; lastTime = plan.decisionMs; planned++;
    }

    @Override public void applied(String id, CapacityBalancePolicy.Plan plan, List<NodeStateSnapshot> after,
            CapacityLifecycleExecutor execution) {
        active();
        if (!id.equals(pending) || Timed.getFireCount() != lastTime || plan.decisionMs != lastTime) {
            throw new IllegalArgumentException("Trace execution has no matching plan");
        }
        JSONArray nodes = new JSONArray(), changed = new JSONArray(), events = new JSONArray();
        Set<String> scope = new HashSet<>();
        for (NodeStateSnapshot n : after) {
            if (!scope.add(n.nodeId) || n.observedAtMs != lastTime) { throw new IllegalArgumentException("Stale or duplicate trace outcome"); }
            nodes.put(node(n, execution.drainingInstanceIds(n.nodeId)));
        }
        if (!scope.equals(nodeIds)) { throw new IllegalArgumentException("Trace execution scope differs"); }
        for (CapacityStartExecutor.Receipt r : execution.startReceipts()) {
            JSONObject value = receipt(r); String encoded = value.toString();
            if (!encoded.equals(receipts.get(r.requestId))) { changed.put(value); receipts.put(r.requestId, encoded); }
        }
        List<CapacityLifecycleExecutor.Event> allEvents = execution.events();
        for (int i = eventCount; i < allEvents.size(); i++) {
            CapacityLifecycleExecutor.Event e = allEvents.get(i);
            events.put(obj("event_index", i, "at_ms", e.atMs, "decision_id", e.decisionId,
                    "node_id", e.nodeId, "application_id", e.applicationId, "instance_id", e.instanceId, "action", e.action.name()));
        }
        CapacityPlanGuard.Commitments held = execution.commitments();
        append(obj("type", "APPLIED", "run_id", runId, "decision_id", id, "sequence", applied,
                "at_ms", lastTime, "nodes", nodes, "receipt_updates", changed, "lifecycle_events", events,
                "held_processing_per_ms", held.processingPerMs, "held_memory_bytes", held.memoryBytes,
                "finished", execution.isFinished()), true);
        eventCount = allEvents.size(); pending = null; applied++;
    }

    /** Called only after the controlled loop has settled and its completion summary was written. */
    public void complete(PredictiveCapacityController controller) {
        active();
        if (pending != null || !controller.execution.isFinished() || controller.decisionCount() != applied) {
            throw new IllegalStateException("Cannot mark incomplete capacity control complete");
        }
        StringBuilder hash = new StringBuilder();
        for (byte b : digest.digest()) { hash.append(String.format("%02x", b & 255)); }
        append(obj("type", "END", "run_id", runId, "at_ms", Timed.getFireCount(), "planned_count", planned,
                "applied_count", applied, "finished", true, "content_sha256", hash.toString()), false);
        ended = true;
    }

    /** Failure is diagnostic, never a successful native execution or completion marker. */
    public void failure(Throwable error) {
        if (closed || ended || failed) { return; }
        append(obj("type", "ERROR", "run_id", runId, "at_ms", Timed.getFireCount(), "pending_decision_id", pending,
                "error_type", error.getClass().getName(), "message", error.getMessage()), true);
        failed = true;
    }
    private void active() { if (closed || ended || failed) { throw new IllegalStateException("Trace is closed or failed"); } }
    private void append(JSONObject record, boolean hash) {
        String line = record.toString() + "\n";
        byte[] bytes = line.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > 16 * 1024 * 1024) { throw new IllegalArgumentException("Capacity trace record exceeds 16 MiB"); }
        if (writtenBytes + bytes.length > 2L * 1024 * 1024 * 1024) {
            throw new IllegalArgumentException("Capacity trace exceeds the reader's 2 GiB limit");
        }
        try { writer.write(line); writer.flush(); }
        catch (IOException e) { failed = true; throw new UncheckedIOException("Capacity trace write failed", e); }
        writtenBytes += bytes.length;
        if (hash) { digest.update(bytes); }
    }
    /** Closing without complete() intentionally leaves an incomplete journal. */
    @Override public void close() throws IOException { closed = true; writer.close(); }
}
