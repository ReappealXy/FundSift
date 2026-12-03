import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

import org.neo4j.configuration.Config;
import org.neo4j.configuration.GraphDatabaseSettings;
import org.neo4j.configuration.connectors.BoltConnector;
import org.neo4j.configuration.connectors.ConnectorPortRegister;
import org.neo4j.configuration.connectors.ConnectorType;
import org.neo4j.configuration.connectors.HttpConnector;
import org.neo4j.configuration.connectors.HttpsConnector;
import org.neo4j.configuration.helpers.SocketAddress;
import org.neo4j.dbms.api.DatabaseManagementServiceBuilder;
import org.neo4j.io.fs.DefaultFileSystemAbstraction;
import org.neo4j.kernel.impl.security.User;
import org.neo4j.kernel.internal.GraphDatabaseAPI;
import org.neo4j.logging.NullLogProvider;
import org.neo4j.memory.EmptyMemoryTracker;
import org.neo4j.server.security.SecureHasher;
import org.neo4j.server.security.SystemGraphCredential;
import org.neo4j.server.security.auth.CommunitySecurityModule;
import org.neo4j.server.security.auth.FileUserRepository;

public class GraphServer {
    public static void main(String[] args) throws Exception {
        var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        var password = input.readLine();
        if (password == null || !password.matches("[A-Za-z0-9_-]{43}")) {
            throw new IllegalArgumentException("Expected the session password on standard input");
        }
        var directory = Path.of(args[0]).toAbsolutePath();
        if (!Files.exists(directory.resolve(".fundsift-shengfeng-neo4j"))) {
            throw new IllegalArgumentException("Expected a dedicated FundSift graph directory");
        }
        seedInitialPassword(directory);
        var dbms = new DatabaseManagementServiceBuilder(directory)
            .setConfig(GraphDatabaseSettings.auth_enabled, true)
            .setConfig(GraphDatabaseSettings.default_listen_address, new SocketAddress("127.0.0.1"))
            .setConfig(GraphDatabaseSettings.pagecache_memory, 192L * 1024 * 1024)
            .setConfig(GraphDatabaseSettings.preallocate_logical_logs, false)
            .setConfig(BoltConnector.enabled, true)
            .setConfig(BoltConnector.listen_address, new SocketAddress("127.0.0.1", 0))
            .setConfig(HttpConnector.enabled, false)
            .setConfig(HttpsConnector.enabled, false)
            .build();
        var stopped = new AtomicBoolean();
        Runnable shutdown = () -> {
            if (stopped.compareAndSet(false, true)) {
                dbms.shutdown();
            }
        };
        Runtime.getRuntime().addShutdownHook(new Thread(shutdown, "FundSift graph shutdown"));
        try {
            dbms.database("system").executeTransactionally(
                "ALTER USER neo4j SET PASSWORD $password CHANGE NOT REQUIRED",
                Map.of("password", password)
            );
            var database = (GraphDatabaseAPI) dbms.database("neo4j");
            var ports = database.getDependencyResolver().resolveDependency(ConnectorPortRegister.class);
            System.out.println("FUNDSIFT_GRAPH_READY:" + ports.getLocalAddress(ConnectorType.BOLT).getPort());
            System.out.flush();
            input.readLine();
        } finally {
            shutdown.run();
        }
    }

    private static void seedInitialPassword(Path directory) throws Exception {
        var config = Config.newBuilder().set(GraphDatabaseSettings.neo4j_home, directory).build();
        var authFile = CommunitySecurityModule.getInitialUserRepositoryFile(config);
        if (Files.exists(authFile)) {
            return;
        }
        var bootstrapPassword = new byte[32];
        new SecureRandom().nextBytes(bootstrapPassword);
        try (var fileSystem = new DefaultFileSystemAbstraction()) {
            var repository = new FileUserRepository(fileSystem, authFile, NullLogProvider.getInstance(), EmptyMemoryTracker.INSTANCE);
            var credential = SystemGraphCredential.createCredentialForPassword(
                bootstrapPassword, new SecureHasher()
            );
            repository.start();
            repository.create(new User("neo4j", null, credential, false, false));
            repository.shutdown();
        }
    }
}
