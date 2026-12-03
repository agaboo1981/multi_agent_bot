import "dotenv/config";
import { buildApp } from "./app.js";
import { getPrismaClient } from "./infrastructure/prisma.js";

async function start(): Promise<void> {
  const prisma = getPrismaClient();
  const app = await buildApp({ prisma });
  const port = Number(process.env.PORT || 4000);
  const host = process.env.HOST || "0.0.0.0";

  const shutdown = async () => {
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.listen({ port, host });
  console.log(`User Twin API listening on http://${host}:${port}`);
}

start().catch((err) => {
  console.error("Failed starting User Twin API:", err);
  process.exit(1);
});
