import { seedDatabase } from "../src/db/seed.js";
import { Logger } from "../src/utils/logger.js";

const logger = new Logger("SEED");

const result = seedDatabase();
logger.log(
  `Seed complete | DB: ${result.databasePath} | Site: ${result.domain} | Manifests: ${result.manifestIds.length}`,
);
