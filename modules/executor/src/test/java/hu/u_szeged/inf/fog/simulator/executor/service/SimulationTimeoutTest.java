package hu.u_szeged.inf.fog.simulator.executor.service;

import hu.mta.sztaki.lpds.cloud.simulator.Timed;
import hu.u_szeged.inf.fog.simulator.executor.dao.SimulatorJobDao;
import hu.u_szeged.inf.fog.simulator.executor.model.SimulatorJob;
import hu.u_szeged.inf.fog.simulator.executor.model.filetype.ConfigFileType;

import java.io.File;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import org.junit.Test;
import org.springframework.util.LinkedMultiValueMap;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

public class SimulationTimeoutTest {
    @Test
    public void cancellationIsCheckedBetweenCallbacksAtTheSameTick() {
        var ticks = new AtomicInteger();
        var stop = new AtomicBoolean();
        Timed.resetTimed();
        try {
            schedule(() -> {
                ticks.incrementAndGet();
                stop.set(true);
            });
            schedule(() -> {
                ticks.incrementAndGet();
                stop.set(true);
            });

            assertThrows(CancellationException.class, () -> Timed.simulateUntilLastEvent(stop::get));
            assertEquals(1, ticks.get());
        } finally {
            Timed.resetTimed();
        }
    }

    @Test
    public void nextJobIsNotClaimedUntilTheTimedOutCallbackActuallyReturns() throws Exception {
        var dao = mock(SimulatorJobDao.class);
        when(dao.retrieveNextAvailableJob()).thenReturn(job("first"), job("second"));
        ExecutorService worker = Executors.newSingleThreadExecutor();
        ExecutorService caller = Executors.newSingleThreadExecutor();
        var firstStarted = new CountDownLatch(1);
        var firstInterrupted = new CountDownLatch(1);
        var releaseFirst = new CountDownLatch(1);
        var secondFinished = new AtomicBoolean();
        var firstFinishedNormally = new AtomicBoolean();
        var service = new SimulatorJobExecutorService(dao, worker) {
            @Override
            void simulateJob(SimulatorJob job, long startedAt, BooleanSupplier cancel) {
                Timed.resetTimed();
                if (job.getId().equals("first")) {
                    schedule(() -> {
                        firstStarted.countDown();
                        boolean released = false;
                        while (!released) {
                            try {
                                releaseFirst.await();
                                released = true;
                            } catch (InterruptedException ignored) {
                                // Model a callback that swallows interrupts until it can return.
                                firstInterrupted.countDown();
                            }
                        }
                    });
                    Timed.simulateUntilLastEvent(cancel);
                    firstFinishedNormally.set(true);
                } else {
                    schedule(() -> secondFinished.set(true));
                    Timed.simulateUntilLastEvent(cancel);
                }
            }
        };
        var limit = SimulatorJobExecutorService.class.getDeclaredField("maxRuntimeMilliseconds");
        limit.setAccessible(true);
        limit.setLong(service, 1000);

        try {
            var firstPoll = caller.submit(service::runSimulationForTheNextAvailableJob);
            assertTrue(firstStarted.await(5, TimeUnit.SECONDS));
            firstPoll.get(5, TimeUnit.SECONDS);
            assertTrue(firstInterrupted.await(5, TimeUnit.SECONDS));
            verify(dao).saveSimulatorJobTimedOut("first");

            service.runSimulationForTheNextAvailableJob();
            verify(dao, times(1)).retrieveNextAvailableJob();
            assertFalse(secondFinished.get());

            releaseFirst.countDown();
            worker.submit(() -> {}).get(5, TimeUnit.SECONDS);
            assertFalse(firstFinishedNormally.get());
            service.runSimulationForTheNextAvailableJob();
            verify(dao, times(2)).retrieveNextAvailableJob();
            verify(dao, never()).saveSimulatorJobTimedOut("second");
            assertTrue(secondFinished.get());
        } finally {
            releaseFirst.countDown();
            caller.shutdownNow();
            worker.shutdownNow();
            worker.awaitTermination(5, TimeUnit.SECONDS);
            Timed.resetTimed();
        }
    }

    private static SimulatorJob job(String id) {
        var files = new LinkedMultiValueMap<ConfigFileType, File>();
        for (var type : ConfigFileType.values()) {
            files.add(type, new File("unused-test-input"));
        }
        return SimulatorJob.builder().id(id).configFiles(files).build();
    }

    private static void schedule(Runnable action) {
        new Timed() {
            {
                subscribe(1);
            }

            @Override
            public void tick(long fires) {
                unsubscribe();
                action.run();
            }
        };
    }
}
