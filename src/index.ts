import { createServer } from "node:http";
import { createApp } from "./app.js";
import { prisma } from "./db.js";
import { attachRealtime, closeRealtime } from "./realtime.js";

const port = Number(process.env.PORT ?? 4000);

// One HTTP server for the REST API and socket.io (mounted at /api/socket.io).
const server = createServer(createApp());
attachRealtime(server);
server.listen(port, () => {
  console.log(`StakeForAll API listening on http://localhost:${port}/api`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void closeRealtime().finally(() => {
      server.close(() => {
        void prisma.$disconnect().finally(() => process.exit(0));
      });
    });
  });
}
