package hu.u_szeged.inf.fog.simulator.prediction.balance;

import hu.u_szeged.inf.fog.simulator.application.CapacityStartExecutor;
import hu.u_szeged.inf.fog.simulator.prediction.ForecastSnapshot;
import java.util.Collection;
import java.util.OptionalDouble;
import java.util.OptionalLong;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Versioned value copies for replay. No bean reflection, native objects or non-JSON numbers. */
final class CapacityTraceJson {
    private CapacityTraceJson() { }
    static JSONObject obj(Object... fields) {
        JSONObject value = new JSONObject();
        try {
            for (int i = 0; i < fields.length; i += 2) {
                Object v = fields[i + 1];
                if (v instanceof Long && ((Long) v > 9007199254740991L || (Long) v < -9007199254740991L)) {
                    throw new IllegalArgumentException("Trace integer exceeds exact replay range");
                }
                value.put((String) fields[i], v == null ? JSONObject.NULL : v);
            }
        } catch (JSONException e) { throw new IllegalArgumentException("Invalid trace value", e); }
        return value;
    }
    static JSONArray array(Collection<?> values) {
        JSONArray out = new JSONArray();
        for (Object value : values) { out.put(value instanceof Enum<?> ? ((Enum<?>) value).name() : value); }
        return out;
    }
    static Object number(OptionalLong v) { return v.isPresent() ? v.getAsLong() : JSONObject.NULL; }
    static Object number(OptionalDouble v) { return v.isPresent() ? v.getAsDouble() : JSONObject.NULL; }
    static JSONObject estimate(OptionalDouble v) {
        return v.isEmpty() ? obj("status", "UNAVAILABLE", "value", null) : estimate(v.getAsDouble());
    }
    static JSONObject estimate(double v) {
        if (Double.isNaN(v) || v < 0) { throw new IllegalArgumentException("Invalid clearance estimate"); }
        return obj("status", Double.isInfinite(v) ? "UNBOUNDED" : "FINITE",
                "value", Double.isInfinite(v) ? null : v);
    }
    static JSONObject resources(NodeStateSnapshot.Resources r) {
        return obj("cpu_count", r.cpuCount, "processing_per_core_per_ms", r.processingPerCorePerMs,
                "processing_per_ms", r.totalProcessingPerMs, "memory_bytes", r.memoryBytes,
                "minimum_processing", r.minimumProcessing);
    }
    static JSONObject instance(NodeStateSnapshot.ComputeInstanceState v, Set<Integer> draining) {
        Object task = v.taskWork.isEmpty() ? JSONObject.NULL : obj("input_bytes", v.taskWork.get().inputBytes,
                "started_at_ms", v.taskWork.get().startedAtMs, "initial_compute_work", v.taskWork.get().initialComputeWork,
                "remaining_compute_work", v.taskWork.get().remainingComputeWork,
                "accounted_at_ms", number(v.taskWork.get().accountedAtMs), "registered", v.taskWork.get().registered);
        return obj("instance_id", v.id, "state", v.state, "busy", v.busy, "native_ready", v.ready,
                "draining", draining.contains(v.id), "allocated", v.allocated.isPresent() ? resources(v.allocated.get()) : null,
                "host_index", v.hostIndex.isPresent() ? v.hostIndex.getAsInt() : null, "task", task);
    }
    static JSONObject node(NodeStateSnapshot n, Set<Integer> draining) {
        JSONArray hosts = new JSONArray(), applications = new JSONArray();
        for (NodeStateSnapshot.HostState h : n.hosts) {
            hosts.put(obj("index", h.index, "state", h.state, "total", resources(h.total),
                    "free", resources(h.free), "available_including_reservations", resources(h.availableIncludingReservations)));
        }
        for (NodeStateSnapshot.ApplicationState a : n.applications) {
            JSONArray instances = new JSONArray();
            for (NodeStateSnapshot.ComputeInstanceState v : a.computeInstances) { instances.put(instance(v, draining)); }
            applications.put(obj("application_id", a.applicationId, "accepts_device_data", a.acceptsDeviceData,
                    "instance_spec", a.instanceSpec.isPresent() ? resources(a.instanceSpec.get().requested) : null,
                    "task_max_input_bytes", a.taskSpec.maxInputBytes, "full_batch_compute_work", a.taskSpec.fullBatchComputeWork,
                    "compute_work_per_input_byte", a.taskSpec.computeWorkPerInputByte,
                    "dispatch_interval_ms", a.dispatchIntervalMs, "next_dispatch_at_ms", number(a.nextDispatchAtMs),
                    "instances", instances));
        }
        return obj("node_id", n.nodeId, "observed_at_ms", n.observedAtMs,
                "position", n.position.isPresent() ? obj("latitude", n.position.get().latitudeDegrees,
                        "longitude", n.position.get().longitudeDegrees) : null,
                "coverage", obj("kind", n.deviceCoverage.kind.name(), "radius_meters", number(n.deviceCoverage.radiusMeters)),
                "hosts", hosts, "applications", applications,
                "broker", n.broker.isPresent() ? instance(n.broker.get(), Set.of()) : null,
                "queued_bytes", n.queuedBytes, "running_tasks", n.runningTasks,
                "running_input_bytes", n.runningTaskInputBytes, "completed_tasks", n.completedTasks,
                "completed_input_bytes", n.completedTaskBytes, "incoming_transfers", n.incomingTransfers,
                "remaining_compute_work", number(n.remainingComputeWork));
    }
    static JSONObject point(ForecastSnapshot.Point p) { return obj("latitude", p.latitudeDegrees, "longitude", p.longitudeDegrees); }
    static JSONObject forecast(ForecastSnapshot f) {
        Object prediction = JSONObject.NULL;
        if (f.prediction.isPresent()) {
            ForecastSnapshot.Prediction p = f.prediction.get();
            prediction = obj("model", p.model, "model_version", p.modelVersion, "predictor", p.predictorName,
                    "origin_ms", p.originMs, "published_at_ms", p.publishedAtMs, "selected_at_ms", p.selectedAtMs,
                    "target_ms", p.targetMs, "observed_position", p.observedPosition.isPresent() ? point(p.observedPosition.get()) : null,
                    "predicted_position", p.predictedPosition.isPresent() ? point(p.predictedPosition.get()) : null,
                    "queued_bytes", number(p.queuedBytes));
            if (p.derivation != null) {
                JSONObject extended = (JSONObject) prediction;
                try {
                    extended.put("derivation", p.derivation).put("source_target_ms", p.sourceTargetMs.orElseThrow())
                            .put("source_predicted_position", point(p.sourcePredictedPosition.orElseThrow()));
                } catch (org.json.JSONException e) { throw new IllegalArgumentException(e); }
            }
        }
        return obj("kind", f.kind.name(), "source_run_id", f.runId, "subject_id", f.subjectId,
                "status", f.status.name(), "source_time_ms", number(f.sourceTimeMs), "prediction", prediction,
                "control_preference", f.controlPreference, "selection_reason", f.selectionReason);
    }
    static Object service(MobilityForecastAdapter.ServiceId s) {
        return obj("node_id", s.nodeId, "application_id", s.applicationId);
    }
    static JSONObject mobility(MobilityForecastAdapter.Result r, PredictiveCapacityController.DeviceInput input) {
        JSONArray coverage = new JSONArray();
        for (MobilityForecastAdapter.Signal s : r.coverage) {
            coverage.put(obj("service", service(s.service), "geometry", s.geometry.name(),
                    "distance_at_target_meters", number(s.distanceAtTargetMeters),
                    "boundary_clearance_meters", number(s.boundaryClearanceMeters)));
        }
        boolean observed = input.connection != null && input.connection.observedAtMs <= r.decisionMs
                && input.connection.deviceId.equals(input.deviceId) && input.connection.runId.equals(r.forecast.runId);
        Object observation = !observed ? JSONObject.NULL : obj("source_run_id", input.connection.runId,
                "device_id", input.connection.deviceId, "observed_at_ms", input.connection.observedAtMs,
                "service", input.connection.service.isPresent() ? service(input.connection.service.get()) : null);
        return obj("device_id", input.deviceId, "forecast", forecast(r.forecast), "connection_observation", observation,
                "coverage", coverage, "connection_status", r.connectionStatus.name(), "change", r.change.name(),
                "estimated_connection", r.estimatedConnection.isPresent() ? service(r.estimatedConnection.get()) : null);
    }
    static JSONObject allocation(CapacityBalancePolicy.NodeAllocation a, Set<Integer> actualDraining) {
        NodeDemandEstimator.Demand d = a.demand;
        JSONArray candidates = new JSONArray(), timing = new JSONArray();
        for (NodeDemandEstimator.Candidate c : d.candidates) {
            candidates.put(obj("capacity", c.capacity, "retained_instance_ids", array(c.retainedInstanceIds),
                    "additions", placements(c.additions), "current_clearance_ms", estimate(c.currentClearanceMs),
                    "forecast_clearance_ms", estimate(c.forecastClearanceMs), "pressure", estimate(c.pressure)));
        }
        d.input.timing.startingReadyAtMs.entrySet().stream().sorted(java.util.Map.Entry.comparingByKey())
                .forEach(e -> timing.put(obj("instance_id", e.getKey(), "estimated_ready_at_ms", e.getValue())));
        return obj("node_id", d.input.node.nodeId, "before", node(d.input.node, actualDraining),
                "workload_forecast", forecast(d.workload), "estimable", d.estimable,
                "reserved_capacity", d.reservedCapacity, "native_ready_capacity", d.readyCapacity,
                "work_requested_capacity", d.workRequestedCapacity, "requested_capacity", d.requestedCapacity,
                "approved_target", a.allocatedTarget, "expected_connection_arrivals", d.expectedArrivals,
                "earliest_arrival_target_ms", number(d.earliestArrivalAtMs),
                "current_compute_work", number(d.currentComputeWork), "forecast_queue_compute_work", number(d.forecastQueueComputeWork),
                "additional_reservations", placements(a.additionalReservations), "proposed_idle_release_ids", array(a.proposedIdleReleaseIds),
                "demand_reasons", array(d.reasons), "allocation_reasons", array(a.reasons), "candidates", candidates,
                "history", obj("low_demand_since_ms", number(d.input.history.lowDemandSinceMs),
                        "last_capacity_change_ms", number(d.input.history.lastCapacityChangeMs), "unmet_since_ms", number(d.input.history.unmetSinceMs),
                        "observed_idle_since_ms", number(d.input.history.observedIdleSinceMs),
                        "queue_without_capacity_since_ms", number(d.input.history.queueWithoutCapacitySinceMs)),
                "timing", obj("new_instance_delay_ms", number(d.input.timing.newInstanceDelayMs), "starting", timing,
                        "assumed_draining_instance_ids", array(d.input.timing.drainingInstanceIds)));
    }
    static JSONArray placements(java.util.List<NodeDemandEstimator.Placement> values) {
        JSONArray out = new JSONArray();
        for (NodeDemandEstimator.Placement p : values) {
            out.put(obj("host_index", p.hostIndex, "processing_per_ms", p.processingPerMs, "memory_bytes", p.memoryBytes));
        }
        return out;
    }
    static JSONObject receipt(CapacityStartExecutor.Receipt r) {
        JSONArray transitions = new JSONArray();
        for (CapacityStartExecutor.Transition t : r.transitions) {
            transitions.put(obj("at_ms", t.atMs, "stage", t.stage.name(), "native_state", t.nativeState));
        }
        return obj("run_id", r.runId, "decision_id", r.decisionId, "request_id", r.requestId,
                "node_id", r.nodeId, "application_id", r.applicationId, "host_index", r.hostIndex,
                "instance_id", r.instanceId.isPresent() ? r.instanceId.getAsInt() : null,
                "requested_at_ms", r.requestedAtMs, "processing_per_ms", r.processingPerMs, "memory_bytes", r.memoryBytes,
                "stage", r.stage.name(), "native_allocation_held", r.nativeAllocationHeld,
                "startup_at_ms", number(r.startupAtMs), "ready_at_ms", number(r.readyAtMs),
                "estimated_ready_at_ms", number(r.estimatedReadyAtMs), "ideal_boot_processing_ms", r.idealBootProcessingMs,
                "estimate_overdue", r.estimateOverdue, "failure", r.failure, "transitions", transitions);
    }
}
