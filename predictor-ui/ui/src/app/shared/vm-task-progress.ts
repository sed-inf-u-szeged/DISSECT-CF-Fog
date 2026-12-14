import {ControlExecution, ControlVm} from './NodeControl';

/** A visual estimate at the VM's reserved processing rate. It does not update the recorded task. */
export function estimatedTaskFraction(vm: ControlVm, execution: ControlExecution, time: number): number | null {
  const task = vm.task;
  const rate = vm.allocated?.processingPerMs;
  if (!vm.busy || !vm.ready || !task?.registered || task.completedAtMs!=null || task.progress == null || task.progress >= 1 ||
      task.accountedAtMs == null || !rate || !Number.isFinite(rate) || rate <= 0 ||
      !Number.isFinite(task.initialWork) || task.initialWork <= 0 || !Number.isFinite(task.remainingWork) ||
      task.remainingWork <= 0 || task.remainingWork > task.initialWork ||
      task.accountedAtMs < task.startedAtMs || task.accountedAtMs > execution.atMs ||
      execution.untilMs == null || time < execution.atMs || time >= execution.untilMs || time <= task.accountedAtMs) return null;

  // If the VM was still busy past the nominal finish at the last observation,
  // that rate already disagrees with execution. Keep the measured value only.
  const durationMs = task.remainingWork / rate;
  if (execution.atMs - task.accountedAtMs >= durationMs) return null;
  const elapsedMs = time - task.accountedAtMs;
  return Math.min(1, task.progress + elapsedMs * rate / task.initialWork);
}
