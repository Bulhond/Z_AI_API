-- AlterTable
ALTER TABLE "ChatSession" ADD COLUMN "clarifierEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ChatSession" ADD COLUMN "abapEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ChatSession" ADD COLUMN "sapVersion" TEXT;

-- AlterTable
ALTER TABLE "ChatMessage" ADD COLUMN "type" TEXT NOT NULL DEFAULT 'text';
ALTER TABLE "ChatMessage" ADD COLUMN "meta" TEXT;
