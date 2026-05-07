-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_ChatSession" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "title" TEXT,
    "clarifierEnabled" BOOLEAN NOT NULL DEFAULT false,
    "abapEnabled" BOOLEAN NOT NULL DEFAULT false,
    "sapVersion" TEXT,
    "sapLogonEnabled" BOOLEAN NOT NULL DEFAULT false,
    "sapHost" TEXT,
    "sapClient" TEXT,
    "sapUsername" TEXT,
    "sapPassword" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ChatSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_ChatSession" ("abapEnabled", "clarifierEnabled", "createdAt", "id", "sapVersion", "title", "updatedAt", "userId") SELECT "abapEnabled", "clarifierEnabled", "createdAt", "id", "sapVersion", "title", "updatedAt", "userId" FROM "ChatSession";
DROP TABLE "ChatSession";
ALTER TABLE "new_ChatSession" RENAME TO "ChatSession";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
