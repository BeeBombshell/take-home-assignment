BEGIN;

ALTER TABLE "documents" ADD COLUMN "manifest_id" TEXT;
CREATE UNIQUE INDEX "documents_manifest_id_key" ON "documents"("manifest_id");

COMMIT;
