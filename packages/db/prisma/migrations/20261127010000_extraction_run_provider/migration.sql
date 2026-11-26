BEGIN;

ALTER TABLE "extraction_runs" ADD COLUMN "provider" TEXT, ADD COLUMN "temperature" DOUBLE PRECISION;
UPDATE "extraction_runs" SET "provider" = 'anthropic', "temperature" = 0;
ALTER TABLE "extraction_runs" ALTER COLUMN "provider" SET NOT NULL;

COMMIT;
