import { DATABASE_FILE_NAME } from "../database/LocalDatabase.ts";
import { Database } from "bun:sqlite";
import { join } from "node:path";

// Copies what is committed in a running daemon's database, which is what a restart finds if the daemon dies now.
// Closing the services instead would let them save what a killed daemon loses. Synchronous, so nothing runs meanwhile.
export const saveDatabaseImage = (dataDir: string, imageDir: string) => {
	const database = new Database(join(dataDir, DATABASE_FILE_NAME));
	database.run("VACUUM INTO ?", [join(imageDir, DATABASE_FILE_NAME)]);
	database.close();
};
