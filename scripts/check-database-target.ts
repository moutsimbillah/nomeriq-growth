import { classifyDatabaseTarget } from "./database-target";

const classification = classifyDatabaseTarget(process.env.DATABASE_URL);
console.log(`DATABASE_TARGET=${classification}`);
if (classification === "REFUSED") process.exitCode = 1;
