# Backend integration tests

Run the commands below from `modules/webapp/backend`. Install the Node.js
dependencies with `npm ci` and start Docker (Docker Desktop on Windows or
macOS). Use a local Docker engine with Linux containers. The tests use Node.js
18 or later and pull the official `mongo:7.0` image when it is not cached.

Each test starts its own MongoDB container on a random loopback port and removes
the container and its temporary volumes when the test finishes. There is no
host MongoDB installation, no connection to the application's database, and no
need to start Docker Compose.

```sh
node tests/user-pagination.integration.js
```

The quota and notification test also needs Java and a built executor JAR. From
the **repository root**, build it first:

```sh
./mvnw install
./mvnw -f modules/executor/pom.xml package
```

On Windows use `mvnw.cmd` instead of `./mvnw`. Then run the test from
`modules/webapp/backend`:

```sh
node tests/quota-notification.integration.cjs
```

The quota test starts the backend and executor on the host. Its SMTP fixture
captures mail locally instead of sending it to a real mailbox. If Java is not
on your PATH, set `JAVA_BIN` to the Java executable.
