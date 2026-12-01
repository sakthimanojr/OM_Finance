-- AlterTable
ALTER TABLE "loans" ADD COLUMN IF NOT EXISTS "borrowerName" TEXT;
ALTER TABLE "loans" ADD COLUMN IF NOT EXISTS "borrowerPhone" TEXT;
