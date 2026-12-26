import { type DatabaseHandle } from "../src/db/client.js";
export interface SeedResult {
    siteId: string;
    domain: string;
    manifestIds: string[];
    databasePath: string;
}
export declare function seedDatabase(handle?: DatabaseHandle, baseUrl?: string): SeedResult;
//# sourceMappingURL=seed.d.ts.map