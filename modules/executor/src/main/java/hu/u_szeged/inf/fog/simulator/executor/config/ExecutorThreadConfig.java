package hu.u_szeged.inf.fog.simulator.executor.config;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class ExecutorThreadConfig {

    @Bean(destroyMethod = "shutdown")
    public ExecutorService simulatorWorkerExecutor() {
        return Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "simulator-worker");
            t.setDaemon(false);
            return t;
        });
    }
}
