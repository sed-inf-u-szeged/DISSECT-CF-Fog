#!/bin/bash
echo "Listing files in the current directory:"
ls -la

# Change to the app directory if necessary
cd /usr/src/app

# Print the contents of the directory again
echo "Contents of /usr/src/app:"
ls -la

# Start your Spring Boot application
java -jar dissect-cf-fog-executor-1.0.0-SNAPSHOT.jar