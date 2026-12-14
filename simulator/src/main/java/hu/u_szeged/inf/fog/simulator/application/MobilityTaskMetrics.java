package hu.u_szeged.inf.fog.simulator.application;

import hu.mta.sztaki.lpds.cloud.simulator.iaas.resourcemodel.ResourceConsumption;
import java.util.Optional;
import java.util.OptionalLong;

/** Read-only access to task state for the mobility observation scenario. */
public final class MobilityTaskMetrics {
    private MobilityTaskMetrics() { }

    public static long runningBytes(Application app) {
        return app.utilisedVms.stream().mapToLong(vm -> vm.runningTaskBytes).sum();
    }

    public static long completedBytes(Application app) {
        return app.utilisedVms.stream().mapToLong(vm -> vm.completedTaskBytes).sum();
    }

    public static boolean isRunning(AppVm vm) {
        return vm.isWorking;
    }

    public static long maxTaskInputBytes(Application app) {
        require(app.tasksize > 0, "Maximum task input must be positive");
        return app.tasksize;
    }

    /** Native abstract processing units, NOT bytes, seconds, energy or money. */
    public static double fullTaskComputeWork(Application app) {
        require(Double.isFinite(app.instructions) && app.instructions >= 0, "Invalid task compute work");
        return app.instructions;
    }

    public static double computeWorkPerInputByte(Application app) {
        return fullTaskComputeWork(app) / maxTaskInputBytes(app);
    }

    /** The same proportional batch cost used by Application; accepts one batch. */
    public static double computeWorkForInput(Application app, long bytes) {
        long maximum = maxTaskInputBytes(app);
        double full = fullTaskComputeWork(app);
        require(bytes >= 0 && bytes <= maximum, "Input is outside one task's byte range");
        double work = bytes == maximum ? full : full * bytes / maximum;
        require(Double.isFinite(work), "Task compute work overflow");
        return work;
    }

    public static long dispatchIntervalMs(Application app) {
        require(app.freq > 0, "Dispatch interval must be positive");
        return app.freq;
    }

    /** Read between simulator events. Unsubscribed applications have no scheduled dispatch. */
    public static OptionalLong nextDispatchAtMs(Application app) {
        return app.isSubscribed() ? OptionalLong.of(app.getNextEvent()) : OptionalLong.empty();
    }

    /**
     * Copies the native task's last accounted remaining work without advancing the
     * scheduler. Empty on an idle VM OR an untracked busy VM: callers must inspect
     * isRunning to distinguish zero demand from unknown demand.
     */
    public static Optional<TaskWork> taskWork(AppVm vm) {
        ResourceConsumption task = vm.runningTask;
        if (!vm.isWorking || task == null) { return Optional.empty(); }
        double remaining = task.getUnProcessed();
        require(Double.isFinite(remaining) && remaining >= 0, "Invalid native remaining work");
        OptionalLong accountedAt = OptionalLong.empty();
        if (vm.vm.toBeAdded.contains(task) && Double.compare(remaining, vm.runningTaskInitialWork) == 0) {
            accountedAt = OptionalLong.of(vm.runningTaskStartedAtMs);
        } else if (vm.vm.underProcessing.contains(task)) {
            accountedAt = OptionalLong.of(Math.max(vm.runningTaskStartedAtMs, vm.vm.getLastProcessingTime()));
        }
        return Optional.of(new TaskWork(vm.runningTaskBytes, vm.runningTaskStartedAtMs,
                vm.runningTaskInitialWork, remaining, accountedAt, task.isRegistered()));
    }

    /** Immutable observation. Remaining work can be older than the snapshot time. */
    public static final class TaskWork {
        public final long inputBytes;
        public final long startedAtMs;
        public final double initialComputeWork;
        public final double remainingComputeWork;
        /** Missing for a detached/suspended task; never infer that missing means current. */
        public final OptionalLong accountedAtMs;
        public final boolean registered;

        private TaskWork(long inputBytes, long startedAtMs, double initialComputeWork,
                double remainingComputeWork, OptionalLong accountedAtMs, boolean registered) {
            this.inputBytes = inputBytes;
            this.startedAtMs = startedAtMs;
            this.initialComputeWork = initialComputeWork;
            this.remainingComputeWork = remainingComputeWork;
            this.accountedAtMs = accountedAtMs;
            this.registered = registered;
        }
    }

    private static void require(boolean valid, String message) {
        if (!valid) { throw new IllegalArgumentException(message); }
    }
}
