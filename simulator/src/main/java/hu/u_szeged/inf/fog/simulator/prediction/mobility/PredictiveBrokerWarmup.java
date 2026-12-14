package hu.u_szeged.inf.fog.simulator.prediction.mobility;

import hu.mta.sztaki.lpds.cloud.simulator.DeferredEvent;
import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.mta.sztaki.lpds.cloud.simulator.energy.specialized.IaaSEnergyMeter;
import hu.mta.sztaki.lpds.cloud.simulator.iaas.VirtualMachine;
import hu.mta.sztaki.lpds.cloud.simulator.io.StorageObject;
import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.iot.mobility.GeoLocation;
import hu.u_szeged.inf.fog.simulator.node.ComputingAppliance;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Readiness control consuming published causal CV forecasts; attachment and offloading remain reactive. */
public final class PredictiveBrokerWarmup implements AutoCloseable {
    public static final long HORIZON_MS = 60_000;
    public static final long GRACE_MS = 30_000;
    private final boolean enabled;
    private final Path output;
    private final String runId;
    private final long energyEnd;
    private final BufferedWriter events;
    private final BufferedWriter uploads;
    private final Map<String, Lease> leases = new HashMap<>();
    private final Map<String, Connection> connections = new LinkedHashMap<>();
    private final Map<String, Generated> pendingUploads = new HashMap<>();
    private final List<Long> uploadDelays = new ArrayList<>();
    private final Map<ComputingAppliance, IaaSEnergyMeter> meters = new LinkedHashMap<>();
    private final List<BrokerClock> clocks = new ArrayList<>();
    private final DeferredEvent stopEnergy;
    private boolean energyStopped;
    private long uploadedBytes;
    private long granted;
    private long consumed;
    private long expired;
    private long cancelled;

    private static final class Connection {
        boolean connectedOnce;
        long gapStart = -1;
        long disconnectedMs;
        long gaps;
        long handovers;
    }

    private static final class Generated {
        final String device;
        final long time;
        final long bytes;
        Generated(String device, long time, long bytes) { this.device = device; this.time = time; this.bytes = bytes; }
    }

    private final class Lease {
        final String device;
        final Application app;
        final long until;
        final DeferredEvent expiry;
        Lease(String device, Application app, long until) {
            this.device = device; this.app = app; this.until = until;
            app.reserveBroker(owner(device), until);
            expiry = new DeferredEvent(until - Timed.getFireCount()) {
                @Override protected void eventAction() {
                    if (leases.get(device) == Lease.this) release(device, "EXPIRED");
                }
            };
        }
    }

    private final class BrokerClock implements VirtualMachine.StateChange {
        final ComputingAppliance node;
        VirtualMachine.State state;
        long since;
        long running;
        long runningInWindow;
        long startup;
        long startupInWindow;
        BrokerClock(ComputingAppliance node) {
            this.node = node; state = node.broker.vm.getState(); since = Timed.getFireCount();
            node.broker.vm.subscribeStateChange(this);
            record("BROKER_INITIAL", "", node.name, "state", state.name());
        }
        void accrue(long now) {
            long span = now - since;
            long inWindow = Math.max(0, Math.min(now, energyEnd) - Math.min(since, energyEnd));
            if (state == VirtualMachine.State.RUNNING) { running += span; runningInWindow += inWindow; }
            if (state == VirtualMachine.State.STARTUP) { startup += span; startupInWindow += inWindow; }
            since = now;
        }
        @Override public void stateChanged(VirtualMachine vm, VirtualMachine.State oldState, VirtualMachine.State newState) {
            if (oldState != state) throw new IllegalStateException("Broker state trace is discontinuous");
            accrue(Timed.getFireCount()); state = newState;
            record("BROKER_STATE", "", node.name, "from_state", oldState.name(), "to_state", newState.name());
        }
    }

    public PredictiveBrokerWarmup(Path output, String policy, List<ComputingAppliance> nodes, long energyEnd) throws IOException {
        if (!policy.equals("reactive") && !policy.equals("cv-prewarm")) throw new IllegalArgumentException("Unknown broker policy");
        if (Timed.getFireCount() != 0 || energyEnd <= 0) throw new IllegalArgumentException("Energy comparison must start at zero");
        this.output = output; this.runId = output.getFileName().toString(); this.energyEnd = energyEnd;
        enabled = policy.equals("cv-prewarm");
        events = Files.newBufferedWriter(output.resolve("broker_orchestration_events.jsonl"));
        uploads = Files.newBufferedWriter(output.resolve("device_upload_latency.csv"));
        uploads.write("run_id,device_id,object_id,generated_ms,uploaded_ms,latency_ms,bytes,receiving_node\n");
        for (ComputingAppliance node : nodes) {
            IaaSEnergyMeter meter = new IaaSEnergyMeter(node.iaas);
            if (!meter.startMeter(1000, true)) throw new IllegalStateException("Energy meter did not start");
            meters.put(node, meter); clocks.add(new BrokerClock(node));
        }
        stopEnergy = new DeferredEvent(energyEnd) {
            @Override protected void eventAction() { stopEnergyMeasurement(); }
        };
    }

    private static String owner(String device) { return "mobility-prewarm:" + device; }
    private static String nodeName(Application app) { return app == null ? "NONE" : app.computingAppliance.name; }

    private void record(String kind, String device, String node, Object... fields) {
        try {
            JSONObject event = new JSONObject().put("run_id", runId).put("event", kind)
                    .put("time_ms", Timed.getFireCount()).put("device_id", device).put("node", node);
            for (int i = 0; i < fields.length; i += 2) event.put((String) fields[i], fields[i + 1]);
            events.write(event.toString()); events.newLine(); events.flush();
        } catch (IOException error) { throw new UncheckedIOException(error); }
        catch (JSONException error) { throw new IllegalStateException(error); }
    }

    /** These are the actual association callbacks, including sub-minute reactive reconnects. */
    public void connectionChanged(String device, Application before, Application after) {
        if (before == after) return;
        Connection c = connections.computeIfAbsent(device, key -> new Connection());
        long now = Timed.getFireCount();
        if (after == null && c.connectedOnce) { c.gapStart = now; c.gaps++; }
        if (after != null) {
            if (c.gapStart >= 0) { c.disconnectedMs += now - c.gapStart; c.gapStart = -1; }
            if (before != null) c.handovers++;
            c.connectedOnce = true;
        }
        record("CONNECTION", device, nodeName(after), "from_node", nodeName(before), "to_node", nodeName(after));
        Lease lease = leases.get(device);
        if (lease != null && after == lease.app) release(device, "CONSUMED");
    }

    /** Consume the exact forecast produced by MobilityPositionBaselines, with no route or future observations. */
    public void observe(String device, long now, Application current, JSONObject baselineFrame, boolean active) throws JSONException {
        if (now != Timed.getFireCount()) throw new IllegalArgumentException("Stale warmup observation");
        if (!active) { release(device, "ENDED"); return; }
        JSONObject forecast = null;
        JSONArray predictions = baselineFrame.getJSONArray("predictions");
        for (int i = 0; i < predictions.length(); i++) {
            JSONObject candidate = predictions.getJSONObject(i);
            if (candidate.getString("model").equals("ConstantVelocity")) forecast = candidate;
        }
        if (forecast == null) { release(device, "NO_FORECAST"); return; }
        long target = forecast.getLong("target_ms");
        if (forecast.getLong("origin_ms") != now || target != now + HORIZON_MS
                || forecast.getInt("device_id") != Integer.parseInt(device)
                || !forecast.getString("model_version").equals("baseline-v1")) {
            throw new IllegalArgumentException("Warmup requires the current published CV forecast");
        }
        GeoLocation future = new GeoLocation(forecast.getDouble("predicted_latitude_deg"), forecast.getDouble("predicted_longitude_deg"));
        Application destination = null;
        String reason = "RETAIN_CURRENT";
        if (current == null || !covers(current, future)) {
            List<Application> covered = new ArrayList<>();
            for (Application app : Application.allApplications) if (app.serviceable && covers(app, future)) covered.add(app);
            destination = covered.stream().filter(app -> app.computingAppliance.broker.vm.getState() == VirtualMachine.State.RUNNING)
                    .findFirst().orElse(covered.isEmpty() ? null : covered.get(0));
            reason = destination == null ? "NO_PREDICTED_COVERAGE" : "EXPECTED_HANDOVER";
        }
        record("DECISION", device, nodeName(destination), "policy", enabled ? "cv-prewarm" : "reactive",
                "reason", reason, "current_node", nodeName(current), "origin_ms", now, "target_ms", target,
                "model", "ConstantVelocity", "model_version", "baseline-v1",
                "predicted_latitude_deg", future.latitude, "predicted_longitude_deg", future.longitude);
        if (!enabled) return;
        if (destination == null || destination == current) { release(device, "PREDICTION_CHANGED"); return; }
        Lease previous = leases.get(device);
        if (previous != null) release(device, previous.app == destination ? "RENEWED" : "PREDICTION_CHANGED");
        Lease lease = new Lease(device, destination, target + GRACE_MS);
        leases.put(device, lease); granted++;
        record("LEASE_GRANTED", device, nodeName(destination), "origin_ms", now, "target_ms", target,
                "until_ms", lease.until, "broker_state", destination.computingAppliance.broker.vm.getState().name());
        if (destination.computingAppliance.broker.vm.getState() == VirtualMachine.State.SHUTDOWN || !destination.isSubscribed()) {
            record("PREWARM_REQUEST", device, nodeName(destination));
            destination.subscribeApplication();
        }
    }

    public static boolean covers(Application app, GeoLocation point) {
        return point.calculateDistance(app.computingAppliance.geoLocation) <= app.computingAppliance.range * 1000;
    }

    private void release(String device, String reason) {
        Lease lease = leases.remove(device);
        if (lease == null) return;
        // At the deadline the dispatcher may be iterating this event's bucket.
        // Leave its guarded callback in place instead of mutating that bucket.
        if (Timed.getFireCount() < lease.until) lease.expiry.cancel();
        lease.app.releaseBroker(owner(device));
        if (reason.equals("CONSUMED")) consumed++;
        else if (reason.equals("EXPIRED")) expired++;
        else if (!reason.equals("RENEWED")) cancelled++;
        record("LEASE_RELEASED", device, nodeName(lease.app), "reason", reason, "until_ms", lease.until);
    }

    public void generated(String device, StorageObject object, long time) {
        Generated previous = pendingUploads.put(object.id, new Generated(device, time, object.size));
        if (previous != null) throw new IllegalStateException("Duplicate generated object");
    }

    public void uploaded(String device, StorageObject object, Application receiver, long time) {
        Generated g = pendingUploads.remove(object.id);
        if (g == null || !g.device.equals(device) || g.bytes != object.size || time < g.time) {
            throw new IllegalStateException("Upload does not match a generated object");
        }
        long latency = time - g.time;
        uploadedBytes += object.size; uploadDelays.add(latency);
        try {
            uploads.write(runId + "," + device + ",\"" + object.id.replace("\"", "\"\"") + "\"," + g.time
                    + "," + time + "," + latency + "," + object.size + "," + nodeName(receiver) + "\n");
        } catch (IOException error) { throw new UncheckedIOException(error); }
    }

    private void stopEnergyMeasurement() {
        if (energyStopped) return;
        for (IaaSEnergyMeter meter : meters.values()) meter.stopMeter();
        energyStopped = true;
    }

    public void finish() throws IOException, JSONException {
        if (!energyStopped || !leases.isEmpty() || !pendingUploads.isEmpty()) {
            throw new IllegalStateException("Unsettled warmup leases, energy window or uploads");
        }
        JSONObject devices = new JSONObject();
        long totalGap = 0, gapCount = 0, openGapCount = 0, openGapMs = 0;
        long connectionEnd = Timed.getFireCount();
        for (Map.Entry<String, Connection> entry : connections.entrySet()) {
            Connection c = entry.getValue();
            if (c.gapStart > connectionEnd || c.gapStart < -1 || c.disconnectedMs < 0) {
                throw new IllegalStateException("Invalid device connection interval: " + entry.getKey());
            }
            // A random path can end disconnected after all data has been uploaded.
            // Account for that open interval up to the observation cutoff without
            // inventing a reconnect. Leases/uploads and task drain are checked separately.
            long openMs = c.gapStart >= 0 ? connectionEnd - c.gapStart : 0;
            if (c.gapStart >= 0) openGapCount++;
            openGapMs += openMs;
            long measuredMs = c.disconnectedMs + openMs;
            devices.put(entry.getKey(), new JSONObject().put("gap_count", c.gaps).put("disconnected_ms", measuredMs)
                    .put("closed_gap_disconnected_ms", c.disconnectedMs)
                    .put("open_gap_start_ms", c.gapStart >= 0 ? c.gapStart : JSONObject.NULL)
                    .put("open_gap_disconnected_ms", openMs));
            totalGap += measuredMs; gapCount += c.gaps;
        }
        record("CONNECTION_OBSERVATION_END", "", "NONE", "window_start_ms", 0,
                "window_end_ms", connectionEnd, "open_gap_count", openGapCount);
        JSONArray energy = new JSONArray();
        double totalJ = 0;
        for (BrokerClock clock : clocks) {
            clock.accrue(Timed.getFireCount());
            double joules = meters.get(clock.node).getTotalConsumption() / 1000.0;
            totalJ += joules;
            energy.put(new JSONObject().put("node", clock.node.name).put("energy_joules", joules)
                    .put("broker_running_ms", clock.running).put("broker_running_ms_in_energy_window", clock.runningInWindow)
                    .put("broker_startup_ms", clock.startup).put("broker_startup_ms_in_energy_window", clock.startupInWindow));
        }
        uploadDelays.sort(Long::compareTo);
        JSONObject summary = new JSONObject().put("schema_version", 1).put("status", "COMPLETE").put("run_id", runId)
                .put("broker_policy", enabled ? "cv-prewarm" : "reactive").put("broker_control", enabled)
                .put("association_control", false).put("offload_control", false).put("predictor", "ConstantVelocity")
                .put("forecast_horizon_ms", HORIZON_MS).put("lease_grace_ms", GRACE_MS)
                .put("devices", devices).put("gap_count", gapCount).put("disconnected_ms", totalGap)
                .put("connection_accounting", "RIGHT_CENSORED_AT_SIMULATION_END_V1")
                .put("connection_window_start_ms", 0).put("connection_window_end_ms", connectionEnd)
                .put("open_gap_count", openGapCount).put("open_gap_disconnected_ms", openGapMs)
                .put("connection_gap_definition", "After first connection; includes open gaps through final settlement, including drain; open does not mean reconnected")
                .put("leases_granted", granted).put("leases_consumed", consumed).put("leases_expired", expired).put("leases_cancelled", cancelled)
                .put("pending_leases", 0).put("upload_count", uploadDelays.size()).put("uploaded_bytes", uploadedBytes)
                .put("upload_latency_definition", "DATA_GENERATION_COMPLETE_TO_UPLOAD_COMPLETE; includes local buffering and transfer; not end-to-end task latency")
                .put("upload_latency_mean_ms", uploadDelays.stream().mapToLong(Long::longValue).average().orElse(0))
                .put("upload_latency_p95_ms", uploadDelays.isEmpty() ? 0 : uploadDelays.get((int) Math.ceil(uploadDelays.size() * .95) - 1))
                .put("upload_latency_max_ms", uploadDelays.isEmpty() ? 0 : uploadDelays.get(uploadDelays.size() - 1))
                .put("energy_window_start_ms", 0).put("energy_window_end_ms", energyEnd)
                .put("energy_scope", "All infrastructure PMs: CPU, PM-local disk and NIC model; excludes device battery, external repositories and predictor host")
                .put("energy_meter", "DISSECT IaaSEnergyMeter; W*ms divided by 1000 for J; 1000 ms refresh")
                .put("energy_joules", totalJ).put("nodes", energy);
        uploads.flush(); events.flush();
        Files.writeString(output.resolve("broker_orchestration_summary.json"), summary.toString(2) + "\n");
    }

    @Override public void close() throws IOException {
        for (String device : new ArrayList<>(leases.keySet())) release(device, "CLOSED");
        stopEnergy.cancel(); stopEnergyMeasurement();
        for (BrokerClock clock : clocks) clock.node.broker.vm.unsubscribeStateChange(clock);
        try { events.close(); } finally { uploads.close(); }
    }
}
