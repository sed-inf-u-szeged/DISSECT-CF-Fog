
package hu.u_szeged.inf.fog.simulator.iot.strategy;

import hu.u_szeged.inf.fog.simulator.application.Application;
import hu.u_szeged.inf.fog.simulator.iot.mobility.MobilityEvent;

import java.util.ArrayList;

public class MultiCriteriaDeviceStrategy extends DeviceStrategy {

    @Override
    public void findApplication() {
        this.chosenApplication = null;

        ArrayList<Application> availableApplications =
                this.getAvailableApplications();

        if (availableApplications.isEmpty()) {
            MobilityEvent.refresh(this.device, null);
            return;
        }

        // Calculate the minimum and maximum values for normalization.
        double minDistance = Double.MAX_VALUE;
        double maxDistance = -Double.MAX_VALUE;

        double minLoad = Double.MAX_VALUE;
        double maxLoad = -Double.MAX_VALUE;

        double minCost = Double.MAX_VALUE;
        double maxCost = -Double.MAX_VALUE;

        for (Application app : availableApplications) {
            double distance = this.device.geoLocation
                    .calculateDistance(app.computingAppliance.geoLocation);

            double load = app.computingAppliance.getLoadOfResource();

            double cost = app.instance.pricePerTick;

            minDistance = Math.min(minDistance, distance);
            maxDistance = Math.max(maxDistance, distance);

            minLoad = Math.min(minLoad, load);
            maxLoad = Math.max(maxLoad, load);

            minCost = Math.min(minCost, cost);
            maxCost = Math.max(maxCost, cost);
        }

        double bestScore = Double.MAX_VALUE;

        for (Application app : availableApplications) {
            double distance = this.device.geoLocation
                    .calculateDistance(app.computingAppliance.geoLocation);

            double load = app.computingAppliance.getLoadOfResource();

            double cost = app.instance.pricePerTick;

            // Normalize all criteria to the range [0, 1].
            double normalizedDistance = maxDistance == minDistance
                    ? 0.0
                    : (distance - minDistance)
                    / (maxDistance - minDistance);

            double normalizedLoad = maxLoad == minLoad
                    ? 0.0
                    : (load - minLoad) / (maxLoad - minLoad);

            double normalizedCost = maxCost == minCost
                    ? 0.0
                    : (cost - minCost) / (maxCost - minCost);

            // Lower score means a better application.
            double score = 0.2 * normalizedDistance
                    + 0.2 * normalizedLoad
                    + 0.6 * normalizedCost;

            if (score < bestScore) {
                bestScore = score;
                this.chosenApplication = app;
            }
        }

        MobilityEvent.refresh(this.device, this.chosenApplication);
    }
}
